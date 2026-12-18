import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { createBrain } = await import('../lib/brain.js')
const { Engine } = await import('../lib/engine.js')
const { createSelfEvolver } = await import('../lib/self-evolve.js')
const { applyMemoryOps, memoryItems } = await import('../lib/memory-ops.js')
const { registerCoreTools } = await import('../lib/tools.js')
const { loopbackAdapter, drain } = await import('./adapters/loopback.mjs')

const quiet = { logger: { warn() {} } }
const members = [
  { id: 'u-a', address: 'a@x', name: '小明' },
  { id: 'u-b', address: 'b@x', name: '小红' },
]

async function groupSetup(prefix = 'ouk-group-') {
  const home = tempDir(prefix)
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  await core.saveSettings({ evolveCooldownMs: 0, evolveMinEntries: 1, evolveDailyCalls: 10 })
  const event = core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'g1', name: '周末群', isGroup: true, members },
    sender: { id: 'u-a', address: 'a@x', name: '小明' },
    message: { id: 'm1', text: '我挺怕冷的', at: Date.now(), addressed: true },
  })
  const conversation = core.conversation('loopback', 'g1')
  const group = core.person(conversation.personId)
  const sender = core.person(event.personId)
  const memberById = new Map(group.members.map((member) => [member.externalId, member]))
  const other = core.person(memberById.get('u-b').personId)
  return { core, home, conversation, group, sender, other }
}

function append(conversation, entries) {
  let seq = Number(conversation.historySeq) || 0
  for (const entry of entries) conversation.history.push({ ts: Date.now(), ...entry, seq: ++seq })
  conversation.historySeq = seq
  return seq
}

test('a group is its own entity while every message keeps its real sender', async () => {
  const { core, conversation, group, sender, other } = await groupSetup('group-core-')
  assert.equal(conversation.isGroup, true)
  assert.equal(conversation.personId, group.id)
  assert.equal(group.kind, 'group')
  assert.equal(group.name, '周末群')
  assert.equal(group.isOwner, false)
  assert.equal(group.members.length, 2)
  assert.equal(core.status().people, 2)
  assert.equal(core.status().groups, 1)
  assert.equal(core.ownerPerson(), null)

  const second = core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'g1', name: '周末群', isGroup: true, members },
    sender: { id: 'u-b', address: 'b@x', name: '小红' },
    message: { id: 'm2', text: '我也怕冷', at: Date.now(), addressed: false, mentions: [{ id: 'u-a' }] },
  })
  assert.equal(second.personId, other.id)
  assert.equal(second.groupId, group.id)
  assert.equal(second.message.addressed, false)
  assert.equal(second.message.mentions[0].personId, sender.id)
  assert.equal(second.message.mentions[0].name, '小明')
  assert.equal(conversation.lastSenderName, '小红')
  assert.equal(conversation.lastSenderPersonId, other.id)

  applyMemoryOps(group, [
    { action: 'add', track: 'memory', kind: 'relationship', text: '小明和小红都怕冷', triggers: ['怕冷'] },
  ])
  await core.save()
  const savedGroupId = group.id
  await core.stop()

  const restarted = new OukCore(quiet)
  await restarted.start()
  const conv = restarted.conversation('loopback', 'g1')
  const restored = restarted.person(conv.personId)
  assert.equal(conv.personId, savedGroupId)
  assert.equal(restored.kind, 'group')
  assert.equal(restored.members.length, 2)
  assert.ok(memoryItems(restored).some((item) => item.kind === 'relationship' && item.text.includes('怕冷')))
  assert.equal(restarted.status().groups, 1)
  await restarted.stop()
})

test('group prompts carry sender, members, relationships and other members memory', async () => {
  const { core, conversation, group, sender, other } = await groupSetup('group-prompt-')
  applyMemoryOps(group, [
    { action: 'add', track: 'memory', kind: 'relationship', text: '小明和小红都怕冷', triggers: ['怕冷'] },
  ])
  applyMemoryOps(other, [
    { action: 'add', track: 'memory', kind: 'fact', text: '小红也怕冷', triggers: ['怕冷'] },
  ])
  const seen = []
  const brain = createBrain(core, {
    ask: async ({ prompt, system }) => {
      seen.push({ prompt, system })
      return '嗯'
    },
  })
  const message = { message: { text: '我挺怕冷的', mentions: [] }, personId: sender.id, addressed: false }
  await brain(message, { conversation, person: group, sender })
  assert.equal(seen.length, 1)
  assert.match(seen[0].prompt, /\[Group chat\] This is the group "周末群"/)
  assert.match(seen[0].prompt, /\[Current speaker\] 小明\. You were not addressed directly this time\./)
  assert.match(seen[0].prompt, /\[Mentioned in this message\]|\[Members\]/)
  assert.match(seen[0].prompt, /小明和小红都怕冷/)
  assert.match(seen[0].prompt, /小红也怕冷/)
  assert.match(seen[0].prompt, /- 小明: 我挺怕冷的/)
  assert.doesNotMatch(seen[0].prompt, /talking to "周末群" in a private chat/)
  assert.doesNotMatch(seen[0].system, /小明和小红都怕冷|小红也怕冷/)
  await core.stop()
})

test('engine writes the sender into group history and gives the brain the group target', async () => {
  const { core, sender, other } = await groupSetup('group-engine-')
  const adapter = loopbackAdapter({ capabilities: { groups: true } })
  await core.attachAdapter(adapter)
  const seen = []
  const engine = new Engine(core, {
    brain: async (message, context) => {
      seen.push({ addressed: message.message.addressed, sender: context.sender?.name, person: context.person?.kind, groupId: context.person?.id })
      return null
    },
    gapMs: 0,
    logger: quiet.logger,
  })
  engine.start()
  const first = core.receiveMessage({
    adapterId: 'loopback', chat: { id: 'g1', name: '周末群', isGroup: true, members },
    sender: { id: 'u-b', address: 'b@x', name: '小红' },
    message: { id: 'm2', text: '我也怕冷', at: Date.now(), addressed: false },
  })
  await drain(engine, first.conversationKey)
  const conv = core.conversation('loopback', 'g1')
  assert.equal(conv.history[0].name, '小红')
  assert.equal(conv.history[0].personId, other.id)
  assert.equal(conv.lastSenderName, '小红')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].addressed, false)
  assert.equal(seen[0].sender, '小红')
  assert.equal(seen[0].person, 'group')
  assert.equal(seen[0].groupId, conv.personId)
  assert.equal(adapter.sent.length, 0)
  await engine.stop()
  await core.stop()
})

test('group reflection writes group relationships, member facts and group lessons', async () => {
  const { core, conversation, group, sender, other } = await groupSetup('group-evolve-')
  append(conversation, [
    { role: 'friend', name: '小明', personId: sender.id, text: '我挺怕冷的' },
    { role: 'friend', name: '小红', personId: other.id, text: '我也怕冷' },
  ])
  let prompt = ''
  const evolver = createSelfEvolver({
    core,
    ask: async (text, options) => {
      prompt = text
      assert.equal(options.purpose, 'ouk-evolve-group-reflect')
      return JSON.stringify({
        skip: false,
        operations: [
          { target: 'group', action: 'add', kind: 'relationship', text: '小明和小红都怕冷', triggers: ['怕冷'] },
          { target: '小红', action: 'add', kind: 'fact', text: '小红也怕冷', triggers: ['怕冷'] },
          { target: '不存在的人', action: 'add', kind: 'fact', text: '没人' },
        ],
        lessons: { add: ['群里有人怕冷时可以说一句'], remove: [] },
      })
    },
  })
  const result = await evolver.afterTurn({ conversation, person: group, sender, turnInfo: { tools: [] } })
  assert.equal(result.ok, true)
  assert.equal(result.applied, 2)
  assert.equal(result.rejected, 1)
  assert.match(prompt, /最近这段群聊/)
  assert.match(prompt, /小明: 我挺怕冷的/)
  assert.match(prompt, /小红: 我也怕冷/)
  assert.match(prompt, /target/)
  assert.ok(memoryItems(group).some((item) => item.kind === 'relationship' && item.text.includes('怕冷')))
  assert.ok(memoryItems(other).some((item) => item.text.includes('小红也怕冷')))
  assert.ok(group.lessons.map((item) => item.text).join('\n').includes('群里有人怕冷时可以说一句'))
  assert.equal(fs.existsSync(path.join(core.root, 'evolve.md')), false)
  assert.equal(core.state.evolve.byPerson[group.id].seq, 2)
  assert.ok(evolver.status().people.every((person) => person.id !== group.id))
  const consolidated = await evolver.consolidate({ personId: group.id, force: true })
  assert.equal(consolidated.skipped, 'group')

  const entry = core.state.evolve.byPerson[group.id]
  entry.nudge = 2
  await core.saveSettings({ memoryNudgeInterval: 2 })
  assert.match(evolver.nudgeLine(group), /\[Group memory nudge\]/)
  await core.stop()
})

test('ouk_note can target the group, the speaker or a named member', async () => {
  const { core, conversation, group, sender, other } = await groupSetup('group-tools-')
  await core.attachAdapter(loopbackAdapter({ capabilities: { groups: true } }))
  core.setConversationSession(conversation.key, 'group-session')
  const tools = new Map()
  const ctx = { tools: { register: (definition) => { tools.set(definition.name, definition); return () => tools.delete(definition.name) } } }
  registerCoreTools(ctx, core)
  const note = tools.get('ouk_note')
  const exec = { agent: { session: { id: 'group-session' } } }

  const memberNote = await note.execute({ kind: 'memory', about: '小红', text: '小红也怕冷', triggers: ['怕冷'], memoryKind: 'fact' }, exec)
  assert.equal(memberNote.ok, true)
  assert.ok(memoryItems(other).some((item) => item.text.includes('小红也怕冷')))
  assert.equal(memoryItems(group).some((item) => item.text.includes('小红也怕冷')), false)

  const groupNote = await note.execute({ kind: 'memory', about: 'group', text: '周末一起爬山', memoryKind: 'fact' }, exec)
  assert.equal(groupNote.ok, true)
  assert.ok(memoryItems(group).some((item) => item.text.includes('周末一起爬山')))

  const speakerNote = await note.execute({ kind: 'memory', about: 'speaker', text: '小明怕冷', memoryKind: 'fact' }, exec)
  assert.equal(speakerNote.ok, true)
  assert.ok(memoryItems(sender).some((item) => item.text.includes('小明怕冷')))

  const missing = await note.execute({ kind: 'memory', about: '不存在的人', text: '没人' }, exec)
  assert.equal(missing.ok, false)
  assert.match(missing.text, /群成员里没找到/)
  await core.stop()
})
