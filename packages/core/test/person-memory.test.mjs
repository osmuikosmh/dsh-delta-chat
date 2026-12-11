import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const { OukCore } = await import('../lib/core.js')
const { MemoryKeeper } = await import('../lib/memory.js')
const { conversationView } = await import('../lib/brain.js')
const { registerCoreTools } = await import('../lib/tools.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')

function freshCore(prefix) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  process.env.DSH_HOME = home
  return new OukCore({ logger: { warn() {} } })
}

test('one person, two adapters: memory and notes are shared', async () => {
  const core = freshCore('ouk-person-')
  await core.start()
  const a = loopbackAdapter({ id: 'alpha' })
  const b = loopbackAdapter({ id: 'beta' })
  await core.attachAdapter(a)
  await core.attachAdapter(b)

  const first = core.resolvePerson({ adapterId: 'alpha', address: 'same@human' })
  core.linkIdentity({ personId: first.personId, adapterId: 'beta', address: 'same@human' })
  const chatA = core.ensureConversation({ adapterId: 'alpha', chatId: 'a1', name: '同一个人', personId: first.personId })
  const chatB = core.ensureConversation({ adapterId: 'beta', chatId: 'b1', name: '同一个人', personId: first.personId })

  // A summary produced while talking on adapter A.
  const keeper = new MemoryKeeper({ ask: async () => '她叫阿岚，住在杭州，喜欢雨天。', keep: 2, minAbsorb: 2 })
  for (let i = 0; i < 4; i += 1) chatA.history.push({ seq: i + 1, role: i % 2 ? 'me' : 'them', name: '阿岚', text: `消息 ${i}`, ts: Date.now() })
  assert.equal(await keeper.absorb(chatA, core.person(first.personId)), true)
  const person = core.person(first.personId)
  assert.match(person.longMemory, /杭州/)
  assert.equal(core.conversation('beta', 'b1').longMemory, '', 'the summary is not copied into the other transcript')

  // Talking on adapter B sees the same memory.
  const viewB = conversationView(core.conversation('beta', 'b1'), person)
  assert.match(viewB.longMemory, /杭州/)

  // Notes follow the person too.
  const tools = new Map()
  registerCoreTools({ tools: { register: (d) => { tools.set(d.name, d); return () => tools.delete(d.name) } } }, core, {})
  const note = tools.get('ouk_note')
  core.setConversationSession(chatB.key, 'sess-b')
  assert.equal((await note.execute({ kind: 'memory', text: '她怕黑。', triggers: ['怕黑'] }, { agent: { session: { id: 'sess-b' } } })).ok, true)
  assert.match(core.person(first.personId).memory, /怕黑/)
  assert.equal(core.person(first.personId).memories['怕黑'], '她怕黑。')
  await core.stop()
})

test('state v2 memory is lifted onto the person', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ouk-mig-'))
  process.env.DSH_HOME = home
  const stateFile = path.join(home, 'ouk', 'state.json')
  fs.mkdirSync(path.dirname(stateFile), { recursive: true })
  fs.writeFileSync(stateFile, JSON.stringify({
    version: 2,
    people: { 'p-1': { id: 'p-1', name: '老友', identities: [{ adapterId: 'delta-chat', address: 'old@x' }] } },
    conversations: { 'delta-chat:9': { key: 'delta-chat:9', adapterId: 'delta-chat', chatId: '9', personId: 'p-1', memory: '喜欢猫', memories: { 猫: '喜欢猫' }, longMemory: '老摘要', history: [] } },
    seen: [], schedules: [], adapterIds: [],
  }))
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const person = core.person('p-1')
  assert.equal(person.memory, '喜欢猫')
  assert.equal(person.memories['猫'], '喜欢猫')
  assert.equal(person.longMemory, '老摘要')
  assert.equal(core.state.version, 3)
  await core.stop()
})
