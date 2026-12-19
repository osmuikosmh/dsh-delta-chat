import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { runCommand } = await import('../lib/commands.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')

const quiet = { logger: { warn() {} } }

async function setup() {
  const home = tempDir('ouk-delete-')
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  const calls = []
  const adapter = loopbackAdapter()
  adapter.deleteUser = async (payload) => {
    calls.push(payload)
    return { deleted: 1, missing: 0 }
  }
  await core.attachAdapter(adapter)
  const owner = core.resolvePerson({ adapterId: 'loopback', address: 'owner@x', name: '主人' })
  await core.setOwner(owner.personId)
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '主人', personId: owner.personId })
  return { core, adapter, calls, owner, conversation, home }
}

test('deleting a user needs confirmation and does not touch adapters before that', async () => {
  const { core, calls } = await setup()
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'friend@x', name: '小明' })
  await assert.rejects(() => core.deletePerson({ personId: person.personId, scope: 'all' }), /二次确认/)
  assert.equal(calls.length, 0)
  assert.ok(core.person(person.personId))
  await core.stop()
})

test('adapter-only deletion keeps the kernel user and leaves memories untouched', async () => {
  const { core, calls, owner } = await setup()
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'friend@x', name: '小明' })
  core.person(person.personId).longMemory = '怕冷'
  const result = await core.deletePerson({ personId: person.personId, scope: 'adapter', confirm: true })
  assert.equal(result.scope, 'adapter')
  assert.equal(result.kernel.deleted, false)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].identities, [{ adapterId: 'loopback', address: 'friend@x' }])
  assert.ok(core.person(person.personId))
  assert.equal(core.person(person.personId).longMemory, '怕冷')
  assert.match(result.summary, /内核用户「小明」保留/)
  assert.ok(core.person(owner.personId).isOwner, 'the owner flag is untouched')
  await core.stop()
})

test('deleting both sides removes conversations, schedules, group links, evolve state and files', async () => {
  const { core, calls } = await setup()
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'friend@x', name: '小明' })
  await core.setOwner(person.personId)
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c2', name: '小明', personId: person.personId })
  core.state.schedules.push({
    id: 'schedule-1',
    conversationKey: conversation.key,
    adapterId: 'loopback',
    chatId: 'c2',
    text: '提醒',
    note: '',
    at: Date.now() + 60_000,
    everySeconds: null,
    createdAt: Date.now(),
  })
  const group = core.ensureGroup({ adapterId: 'loopback', chatId: 'g1', name: '群' })
  group.members.push({ personId: person.personId, externalId: '2', name: '小明', address: 'friend@x' })
  core.state.evolve.byPerson[person.personId] = { seq: 3 }
  core.state.evolve.drafts.d1 = { id: 'd1', sourcePersonId: person.personId, status: 'draft' }
  core.state.mergeCodes[person.personId] = { code: '123456', expiresAt: Date.now() + 60_000, personId: person.personId }
  await core.ensurePersonDir(person.personId)
  fs.writeFileSync(path.join(core.personDir(person.personId), 'workspace', 'note.txt'), 'hello')

  const result = await core.deletePerson({ personId: person.personId, scope: 'all', confirm: true })
  assert.equal(calls.length, 1)
  assert.equal(result.kernel.deleted, true)
  assert.equal(result.kernel.conversations, 1)
  assert.equal(result.kernel.schedules, 1)
  assert.equal(result.kernel.groupMembers, 1)
  assert.equal(result.kernel.drafts, 1)
  assert.equal(result.kernel.ownerCleared, true)
  assert.equal(core.person(person.personId), null)
  assert.equal(core.conversation('loopback', 'c2'), null)
  assert.equal(core.state.schedules.some((entry) => entry.id === 'schedule-1'), false)
  assert.equal(group.members.some((member) => member.personId === person.personId), false)
  assert.equal(core.state.evolve.byPerson[person.personId], undefined)
  assert.equal(core.state.evolve.drafts.d1, undefined)
  assert.equal(core.state.mergeCodes[person.personId], undefined)
  assert.equal(core.ownerPerson(), null)
  assert.equal(core.state.pairCode, '')
  assert.equal(fs.existsSync(core.personDir(person.personId)), false)
  assert.match(result.summary, /内核用户「小明」已删除/)
  assert.match(result.summary, /主人绑定已解除/)
  await core.stop()
})

test('an adapter failure is reported but does not stop the kernel cleanup', async () => {
  const { core, adapter } = await setup()
  adapter.deleteUser = async () => ({ deleted: 0, missing: 0, error: '网络断了' })
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'friend@x', name: '小明' })
  const result = await core.deletePerson({ personId: person.personId, scope: 'all', confirm: true })
  assert.equal(result.adapters[0].status, 'failed')
  assert.equal(result.adapters[0].error, '网络断了')
  assert.equal(core.person(person.personId), null)
  assert.match(result.summary, /loopback 删除失败：网络断了/)
  await core.stop()
})

test('/delete previews first and only deletes after confirm; adapter-only keeps the user', async () => {
  const { core, adapter, calls, owner, conversation } = await setup()
  const friend = core.resolvePerson({ adapterId: 'loopback', address: 'friend@x', name: '小明' })

  assert.equal(await runCommand(core, { conversation, person: owner, text: '/delete 小明' }), true)
  assert.match(adapter.sent.at(-1).text, /将删除用户「小明」/)
  assert.match(adapter.sent.at(-1).text, /confirm/)
  assert.equal(calls.length, 0)
  assert.ok(core.person(friend.personId))

  assert.equal(await runCommand(core, { conversation, person: owner, text: '/delete confirm 小明' }), true)
  assert.equal(calls.length, 1)
  assert.equal(core.person(friend.personId), null)
  assert.equal(core.person(owner.personId).isOwner, true, 'deleting a non-owner keeps the owner')
  assert.match(adapter.sent.at(-1).text, /内核用户「小明」已删除/)

  const other = core.resolvePerson({ adapterId: 'loopback', address: 'other@x', name: '小红' })
  assert.equal(await runCommand(core, { conversation, person: owner, text: '/delete adapter 小红' }), true)
  assert.match(adapter.sent.at(-1).text, /只删除适配器里的联系人/)
  assert.ok(core.person(other.personId))
  assert.equal(await runCommand(core, { conversation, person: owner, text: '/delete confirm adapter 小红' }), true)
  assert.ok(core.person(other.personId), 'adapter-only deletion keeps the kernel person')
  assert.equal(calls.length, 2)
  assert.match(adapter.sent.at(-1).text, /内核用户「小红」保留/)
  await core.stop()
})

test('/delete can remove a group without touching adapter contacts', async () => {
  const { core, adapter, calls, owner, conversation } = await setup()
  const groupConversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'g1', name: '周末群', isGroup: true })
  const group = core.person(groupConversation.personId)
  assert.equal(group.kind, 'group')

  assert.equal(await runCommand(core, { conversation, person: owner, text: '/delete 周末群' }), true)
  assert.match(adapter.sent.at(-1).text, /将删除群聊「周末群」/)
  assert.match(adapter.sent.at(-1).text, /群成员和平台上的群不受影响/)
  assert.ok(core.person(group.id))

  assert.equal(await runCommand(core, { conversation, person: owner, text: '/delete adapter 周末群' }), true)
  assert.match(adapter.sent.at(-1).text, /群聊没有适配器联系人可删/)
  assert.ok(core.person(group.id))

  assert.equal(await runCommand(core, { conversation, person: owner, text: '/delete confirm 周末群' }), true)
  assert.match(adapter.sent.at(-1).text, /群聊「周末群」已删除/)
  assert.equal(calls.length, 0)
  assert.equal(core.person(group.id), null)
  assert.equal(core.conversation('loopback', 'g1'), null)
  await core.stop()
})

test('/delete is owner-only', async () => {
  const { core, adapter, owner, conversation } = await setup()
  const friend = core.resolvePerson({ adapterId: 'loopback', address: 'friend@x', name: '小明' })
  assert.equal(await runCommand(core, { conversation, person: friend, text: '/delete 小明' }), true)
  assert.match(adapter.sent.at(-1).text, /只有主人/)
  assert.ok(core.person(friend.personId))
  assert.ok(core.person(owner.personId))
  await core.stop()
})
