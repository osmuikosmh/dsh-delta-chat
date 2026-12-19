import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { runCommand } = await import('../lib/commands.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')

async function setup() {
  const home = tempDir('ouk-merge-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  const sent = []
  core.outbound = { async sayText(_c, text) { sent.push(text) } }
  await core.start()
  await core.attachAdapter({ ...loopbackAdapter({ id: 'loopback', displayName: 'Loopback' }) })
  await core.attachAdapter({ ...loopbackAdapter({ id: 'other', displayName: 'Other' }) })
  const convA = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: 'A' })
  const convB = core.ensureConversation({ adapterId: 'other', chatId: 'c2', name: 'B' })
  const convC = core.ensureConversation({ adapterId: 'loopback', chatId: 'c3', name: 'C' })
  const personA = core.resolvePerson({ adapterId: 'loopback', address: 'a@x', name: '小A' })
  const personB = core.resolvePerson({ adapterId: 'other', address: 'b@y', name: '小B' })
  const personC = core.resolvePerson({ adapterId: 'loopback', address: 'c@x', name: '小C' })
  convA.personId = personA.personId
  convB.personId = personB.personId
  convC.personId = personC.personId
  return { core, convA, convB, convC, personA, personB, personC, sent }
}

test('/merge without an argument mints one code that lives 60 seconds', async () => {
  const { core, convA, personA, sent } = await setup()
  await runCommand(core, { conversation: convA, person: personA, text: '/merge' })
  const entry = core.state.mergeCodes[personA.personId]
  assert.match(entry.code, /^\d{6}$/)
  assert.ok(entry.expiresAt > Date.now())
  assert.ok(entry.expiresAt <= Date.now() + 60_000)
  assert.ok(sent.at(-1).includes(entry.code))
  assert.match(sent.at(-1), /60 秒/)

  const again = await runCommand(core, { conversation: convA, person: personA, text: '/merge' })
  assert.equal(again, true)
  assert.equal(core.state.mergeCodes[personA.personId].code, entry.code)
  assert.equal(core.state.mergeCodes[personA.personId].expiresAt, entry.expiresAt)

  core.state.mergeCodes[personA.personId].expiresAt = Date.now() - 1
  await runCommand(core, { conversation: convA, person: personA, text: '/merge' })
  const fresh = core.state.mergeCodes[personA.personId]
  assert.notEqual(fresh.expiresAt, entry.expiresAt)
  assert.ok(fresh.expiresAt > Date.now() + 55_000)
})

test('/merge <code> from another adapter folds both users into one', async () => {
  const { core, convA, convB, personA, personB, sent } = await setup()
  await runCommand(core, { conversation: convA, person: personA, text: '/merge' })
  const code = core.state.mergeCodes[personA.personId].code

  const from = core.person(personB.personId)
  const to = core.person(personA.personId)
  from.memory = 'B 的记忆'
  from.longMemory = 'B 的长期记忆'
  from.memories = { 爱好: '钓鱼' }
  to.memory = 'A 的记忆'
  to.longMemory = 'A 的长期记忆'
  to.memories = { 名字: '小A' }
  convB.agentSessionId = 'ouk-old-session'
  convB.agentTurns = 3
  fs.mkdirSync(path.join(core.personDir(personA.personId), 'workspace'), { recursive: true })
  fs.mkdirSync(path.join(core.personDir(personB.personId), 'workspace'), { recursive: true })
  fs.writeFileSync(path.join(core.personDir(personA.personId), 'workspace', 'a.txt'), 'A')
  fs.writeFileSync(path.join(core.personDir(personB.personId), 'workspace', 'b.txt'), 'B')
  fs.writeFileSync(path.join(core.personDir(personB.personId), 'workspace', 'a.txt'), 'B-overwrite')

  await runCommand(core, { conversation: convB, person: personB, text: `/merge ${code}` })
  assert.match(sent.at(-1), /合并好了/)
  assert.equal(core.person(personB.personId), null, 'the redeemer record is gone')
  const merged = core.person(personA.personId)
  assert.ok(merged)
  const identities = merged.identities.map((item) => `${item.adapterId}:${item.address}`).sort()
  assert.deepEqual(identities, ['loopback:a@x', 'other:b@y'])
  assert.deepEqual(merged.mergedUsers, [{ id: personB.personId, name: '小B' }])
  assert.deepEqual(convA.sourceUser, { id: personA.personId, name: '小A' })
  assert.deepEqual(convB.sourceUser, { id: personB.personId, name: '小B' })
  assert.equal(convA.personId, personA.personId)
  assert.equal(convB.personId, personA.personId, 'the redeemer conversation follows the merged person')
  assert.equal(convB.agentSessionId, null)
  assert.equal(convB.agentTurns, 0)
  assert.match(merged.memory, /A 的记忆/)
  assert.match(merged.memory, /B 的记忆/)
  assert.match(merged.longMemory, /A 的长期记忆/)
  assert.match(merged.longMemory, /B 的长期记忆/)
  assert.equal(merged.memories.名字, '小A')
  assert.equal(merged.memories.爱好, '钓鱼')
  const workspace = path.join(core.personDir(personA.personId), 'workspace')
  assert.equal(fs.readFileSync(path.join(workspace, 'b.txt'), 'utf8'), 'B')
  assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8'), 'A', 'existing files are not overwritten')
  assert.ok(fs.readdirSync(workspace).some((name) => name.startsWith('a-merged-') && name.endsWith('.txt')))
  assert.deepEqual(Object.keys(core.state.mergeCodes), [])
})

test('merging several people keeps each original source and conversation owner', async () => {
  const { core, convA, convB, convC, personA, personB, personC } = await setup()
  await core.mergePeople({ fromId: personB.personId, toId: personA.personId })
  await core.mergePeople({ fromId: personC.personId, toId: personA.personId })
  const merged = core.person(personA.personId)
  assert.deepEqual(merged.mergedUsers, [
    { id: personB.personId, name: '小B' },
    { id: personC.personId, name: '小C' },
  ])
  assert.deepEqual(convA.sourceUser, { id: personA.personId, name: '小A' })
  assert.deepEqual(convB.sourceUser, { id: personB.personId, name: '小B' })
  assert.deepEqual(convC.sourceUser, { id: personC.personId, name: '小C' })
  assert.equal(convB.personId, personA.personId)
  assert.equal(convC.personId, personA.personId)
})

test('merge codes must come from another adapter, be unexpired and not be your own', async () => {
  const { core, convC, personA, personC } = await setup()
  await runCommand(core, { conversation: core.ensureConversation({ adapterId: 'loopback', chatId: 'c1' }), person: personA, text: '/merge' })
  const code = core.state.mergeCodes[personA.personId].code

  const own = await runCommand(core, { conversation: convC, person: personA, text: `/merge ${code}` })
  assert.equal(own, true)
  assert.equal(core.person(personC.personId).identities.length, 1)

  const sameAdapter = await runCommand(core, { conversation: convC, person: personC, text: `/merge ${code}` })
  assert.equal(sameAdapter, true)
  assert.equal(core.person(personA.personId)?.identities.length, 1, 'same-adapter merge was refused')
  assert.ok(core.person(personC.personId), 'person C still exists')

  core.state.mergeCodes[personA.personId].expiresAt = Date.now() - 1
  const convB = core.ensureConversation({ adapterId: 'other', chatId: 'c9' })
  const personB = core.resolvePerson({ adapterId: 'other', address: 'b2@y', name: 'B2' })
  convB.personId = personB.personId
  await runCommand(core, { conversation: convB, person: personB, text: `/merge ${code}` })
  assert.ok(core.person(personA.personId)?.identities.length === 1)
})

test('a wrong merge code does not merge anything', async () => {
  const { core, convA, convB, personA, personB, sent } = await setup()
  await runCommand(core, { conversation: convA, person: personA, text: '/merge' })
  const code = core.state.mergeCodes[personA.personId].code
  const wrong = code === '000000' ? '111111' : '000000'
  await runCommand(core, { conversation: convB, person: personB, text: `/merge ${wrong}` })
  assert.match(sent.at(-1), /不对|过期/)
  assert.ok(core.person(personA.personId))
  assert.ok(core.person(personB.personId))
})
