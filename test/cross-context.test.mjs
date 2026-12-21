import assert from 'node:assert/strict'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { createBrain } = await import('../lib/brain.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')

const quiet = { logger: { warn() {} } }

async function setup() {
  const home = tempDir('ouk-cross-')
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  await core.writePrompt('persona', '你是一只说话很短的鲸鱼。')
  await core.attachAdapter(loopbackAdapter())
  return core
}

test('private chat sees every group the person belongs to', async () => {
  const core = await setup()
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'a@x', name: '小明' })
  const other = core.resolvePerson({ adapterId: 'loopback', address: 'b@x', name: '小红' })
  const members = [
    { id: 'u-a', address: 'a@x', name: person.name },
    { id: 'u-b', address: 'b@x', name: other.name },
  ]
  const receiveGroup = (chatId, name, text, id) => {
    const event = core.receiveMessage({
      adapterId: 'loopback',
      chat: { id: chatId, name, isGroup: true, members },
      sender: { id: 'u-a', address: 'a@x', name: person.name },
      message: { id, text, at: Date.now(), addressed: true },
    })
    const conversation = core.conversation('loopback', chatId)
    conversation.history.push({ role: 'friend', name: person.name, text, ts: Date.now(), seq: 1 })
    return event
  }
  receiveGroup('g1', '周末群', '群里聊到了火锅', 'm1')
  receiveGroup('g2', '游戏群', '游戏群里的消息', 'm2')
  const priv = core.ensureConversation({ adapterId: 'loopback', chatId: 'p-a', name: person.name, personId: person.personId })
  priv.history.push({ role: 'friend', name: person.name, text: '私下说的秘密', ts: Date.now(), seq: 1 })

  const seen = []
  const brain = createBrain(core, { ask: async ({ prompt }) => { seen.push(prompt); return '嗯' } })
  await brain({ message: { text: '在吗' } }, { conversation: priv, person: core.person(person.personId) })
  assert.match(seen[0], /\[Groups this person is in\]/)
  assert.match(seen[0], /周末群/)
  assert.match(seen[0], /游戏群/)
  assert.match(seen[0], /群里聊到了火锅/)
  assert.match(seen[0], /游戏群里的消息/)
  await core.stop()
})

test('group chat sees private context of members it knows', async () => {
  const core = await setup()
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'a@x', name: '小明' })
  const other = core.resolvePerson({ adapterId: 'loopback', address: 'b@x', name: '小红' })
  const members = [
    { id: 'u-a', address: 'a@x', name: person.name },
    { id: 'u-b', address: 'b@x', name: other.name },
  ]
  core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'g1', name: '周末群', isGroup: true, members },
    sender: { id: 'u-a', address: 'a@x', name: person.name },
    message: { id: 'm1', text: '群里说话', at: Date.now(), addressed: true },
  })
  const priv = core.ensureConversation({ adapterId: 'loopback', chatId: 'p-a', name: person.name, personId: person.personId })
  priv.history.push({ role: 'friend', name: person.name, text: '私下说的秘密', ts: Date.now(), seq: 1 })
  const groupConv = core.conversation('loopback', 'g1')
  const groupPerson = core.person(groupConv.personId)

  const seen = []
  const brain = createBrain(core, { ask: async ({ prompt }) => { seen.push(prompt); return '嗯' } })
  await brain({ message: { text: '群里说话' }, personId: person.personId, addressed: true }, {
    conversation: groupConv,
    person: groupPerson,
    sender: core.person(person.personId),
  })
  assert.match(seen[0], /\[Known members' private context\]/)
  assert.match(seen[0], /私下说的秘密/)
  assert.match(seen[0], /never quote or reveal their private chat content in the group/)
  await core.stop()
})
