import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { registerCoreTools } = await import('../lib/tools.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')

const quiet = { logger: { warn() {} } }

function fakeCtx() {
  const tools = new Map()
  return {
    tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) } },
    toolsMap: tools,
  }
}

async function setup() {
  const home = tempDir('ouk-tools-')
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  const adapter = loopbackAdapter()
  await core.attachAdapter(adapter)
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 't1', name: '小明' })
  core.setConversationSession(conversation.key, 'sess-1')
  const ctx = fakeCtx()
  const dispose = registerCoreTools(ctx, core)
  const exec = { agent: { session: { id: 'sess-1' } } }
  return { core, adapter, conversation, ctx, exec, dispose }
}

test('ouk_note writes mood and memory to the bound conversation', async () => {
  const { core, conversation, ctx, exec } = await setup()
  const note = ctx.toolsMap.get('ouk_note')
  assert.equal((await note.execute({ kind: 'mood', text: 'mood-happy 3/5: he said hi' }, exec)).ok, true)
  assert.equal(conversation.mood, 'mood-happy 3/5: he said hi')
  assert.ok(conversation.moodAt > 0)
  await note.execute({ kind: 'memory', text: 'He writes tests', triggers: ['tests'] }, exec)
  assert.match(conversation.memory, /He writes tests/)
  assert.equal(conversation.memories.tests, 'He writes tests')
  await core.stop()
})

test('ouk_note writes global knowledge without touching the current person', async () => {
  const { core, conversation, ctx, exec } = await setup()
  const { knowledgeItems } = await import('../lib/knowledge.js')
  const note = ctx.toolsMap.get('ouk_note')
  const result = await note.execute({
    kind: 'memory', about: 'global', text: 'B 站空间中能查到 UP 主信息', triggers: ['B站', 'UP主'],
  }, exec)
  assert.equal(result.ok, true)
  assert.match(result.text, /global knowledge/i)
  assert.ok(knowledgeItems(core.state).some((item) => /B 站空间/.test(item.text)))
  assert.ok(!conversation.history.some((entry) => /B 站空间/.test(String(entry.text || ''))))
  assert.equal(JSON.stringify(conversation.memories || {}).includes('B 站空间'), false)
  await core.stop()
})

test('ouk_recall finds lines in the transcript', async () => {
  const { core, conversation, ctx, exec } = await setup()
  conversation.history.push({ role: 'friend', text: '昨天那只黑猫', seq: 1 }, { role: 'me', text: '喜欢它吗', seq: 2 })
  const recall = ctx.toolsMap.get('ouk_recall')
  const hit = await recall.execute({ query: '黑猫' }, exec)
  assert.equal(hit.ok, true)
  assert.match(hit.text, /黑猫/)
  const miss = await recall.execute({ query: '跑车' }, exec)
  assert.match(miss.text, /Nothing/)
  await core.stop()
})

test('ouk_unsend recalls own messages and other messages when permitted', async () => {
  const { core, adapter, conversation, ctx, exec } = await setup()
  const unsend = ctx.toolsMap.get('ouk_unsend')
  await core.outbound.say(conversation, ['第一句', '第二句', '第三句'])
  conversation.history.push({ role: 'friend', text: '别人插话', messageId: 'friend-1', seq: 99 })

  assert.equal((await unsend.execute({ ago: 1 }, exec)).ok, true)
  assert.deepEqual(adapter.recalled[0], { chatId: 't1', ids: ['m2'] })
  assert.equal(conversation.history.some((item) => item.text === '第二句'), false)
  assert.equal(conversation.history.some((item) => item.text === '第三句'), true)

  assert.equal((await unsend.execute({}, exec)).ok, true)
  assert.deepEqual(adapter.recalled[1], { chatId: 't1', ids: ['m3'] })

  await core.outbound.say(conversation, ['第四句'])
  const targeted = await unsend.execute({ messageId: 'm4' }, exec)
  assert.equal(targeted.ok, true)
  assert.equal(conversation.history.some((item) => item.text === '第四句'), false)
  assert.equal(conversation.history.some((item) => item.text === '别人插话'), true)

  const before = adapter.recalled.length
  const moderated = await unsend.execute({ messageId: 'friend-1' }, exec)
  assert.equal(moderated.ok, true)
  assert.equal(adapter.recalled.length, before + 1)
  assert.equal(conversation.history.some((item) => item.text === '别人插话'), false)

  conversation.history.push({ role: 'friend', name: '甲', text: '甲插话', messageId: 'friend-2', seq: 100 })
  assert.equal((await unsend.execute({ from: 'others', name: '甲' }, exec)).ok, true)
  assert.equal(conversation.history.some((item) => item.text === '甲插话'), false)

  assert.equal((await unsend.execute({ count: 20 }, exec)).ok, true)
  assert.equal(conversation.history.some((item) => item.role === 'me' && item.text === '第一句'), false)
  await core.stop()
})

test('ouk_unsend leaves group admin and owner messages alone', async () => {
  const { core, adapter, ctx } = await setup()
  const group = core.ensureGroup({ adapterId: 'loopback', chatId: 'g-roles', name: '管理群' })
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'g-roles', personId: group.id, name: '管理群' })
  core.setConversationSession(conversation.key, 'sess-roles')
  core.syncGroupMembers(group, {
    adapterId: 'loopback',
    members: [
      { id: 'u-admin', address: 'admin@x', name: '管理员', role: 'admin' },
      { id: 'u-owner', address: 'owner@x', name: '群主', role: 'owner' },
      { id: 'u-member', address: 'member@x', name: '群员', role: 'member' },
    ],
  })
  const memberBy = (ext) => core.person(group.members.find((item) => item.externalId === ext).personId)
  const admin = memberBy('u-admin')
  const owner = memberBy('u-owner')
  const member = memberBy('u-member')
  conversation.history.push(
    { role: 'friend', name: '管理员', personId: admin.id, text: '管理员说的', messageId: 'admin-1', seq: 100 },
    { role: 'friend', name: '群主', personId: owner.id, text: '群主说的', messageId: 'owner-1', seq: 101 },
    { role: 'friend', name: '群员', personId: member.id, text: '群员说的', messageId: 'member-1', seq: 102 },
  )
  const exec = { agent: { session: { id: 'sess-roles' } } }
  const unsend = ctx.toolsMap.get('ouk_unsend')
  const blocked = await unsend.execute({ messageId: 'admin-1' }, exec)
  assert.equal(blocked.ok, false)
  assert.match(blocked.text, /group admins/)
  const blockedOwner = await unsend.execute({ messageId: 'owner-1' }, exec)
  assert.equal(blockedOwner.ok, false)
  assert.equal(adapter.recalled.length, 0)
  const allowed = await unsend.execute({ messageId: 'member-1' }, exec)
  assert.equal(allowed.ok, true)
  assert.deepEqual(adapter.recalled[0], { chatId: 'g-roles', ids: ['member-1'] })
  assert.equal(conversation.history.some((item) => item.messageId === 'member-1'), false)
  await core.stop()
})

test('prompts allow grudges, proactive recall and moderation', async () => {
  const { SYSTEM_RULES, OWNER_RULES } = await import('../lib/persona.js')
  for (const prompt of [SYSTEM_RULES, OWNER_RULES]) {
    assert.match(prompt, /hold a grudge/)
    assert.match(prompt, /ouk_unsend yourself right away/)
    assert.match(prompt, /never try to recall a message from a group admin or the group owner/)
    assert.match(prompt, /ouk_react/)
    assert.match(prompt, /Swearing is normal speech/)
    assert.match(prompt, /傻逼/)
  }
})

test('ouk_end_turn concludes the running chat turn cleanly', async () => {
  const { core, ctx, exec } = await setup()
  const { AgentBridge } = await import('../lib/agent-bridge.js')
  const cancelled = []
  const agent = {
    id: 'sess-1',
    followup: async () => {},
    whenIdle: async () => {},
    cancel: (options) => { cancelled.push(options) },
    on() { return () => {} },
    dispose: async () => {},
  }
  const agents = { create: async () => ({ agent, dispose: async () => {} }) }
  const bridge = new AgentBridge({
    agents,
    get: (name) => (name === 'agents' ? agents : undefined),
    on: () => () => {},
  }, { systemPrompt: '你是谁' })
  await bridge.ensure()
  let concluded = 0
  const endExec = { ...exec, concludeTurn: () => { concluded += 1 } }
  const end = ctx.toolsMap.get('ouk_end_turn')
  const early = await end.execute({}, endExec)
  assert.equal(early.ok, false)
  assert.match(early.text, /reply has not gone out yet/)
  assert.equal(cancelled.length, 0)
  assert.equal(concluded, 0)
  bridge.midDelivered = 1
  const result = await end.execute({}, endExec)
  assert.equal(result.ok, true)
  assert.match(result.text, /Turn ended/)
  assert.equal(bridge.turnEnded, true)
  assert.equal(concluded, 1)
  assert.deepEqual(cancelled, [])
  await bridge.dispose()
  const again = await end.execute({}, endExec)
  assert.equal(again.ok, false)
  assert.equal(concluded, 1)
  await core.stop()
})

test('prompts make ouk_end_turn optional after mood', async () => {
  const { SYSTEM_RULES, freeTimePrompt } = await import('../lib/persona.js')
  const { core, ctx } = await setup()
  const free = freeTimePrompt({ chat: { name: '小明', history: [] }, now: new Date(), idleMinutes: 60 })
  assert.match(SYSTEM_RULES, /ouk_end_turn is optional/)
  assert.match(SYSTEM_RULES, /the mood note is not a signal to stop/)
  assert.doesNotMatch(SYSTEM_RULES, /call ouk_end_turn as the very last action/)
  assert.match(free, /ouk_end_turn is optional/)
  assert.doesNotMatch(free, /Then, in this order: ouk_wakeup/)
  assert.match(free, /call ouk_wakeup exactly once with the number of minutes/)
  assert.doesNotMatch(free, /sooner|later.*1\.5|pick a direction/)
  assert.match(ctx.toolsMap.get('ouk_wakeup').description, /minutes/)
  assert.match(ctx.toolsMap.get('ouk_note').description, /do not treat it as a signal to stop/)
  assert.match(ctx.toolsMap.get('ouk_end_turn').description, /Optional: call only when you are completely finished/)
  await core.stop()
})

test('prompts tell the model to carry on autonomous activities', async () => {
  const { SYSTEM_RULES, freeTimePrompt, friendPrompt, wakePrompt } = await import('../lib/persona.js')
  const chat = { name: '小明', history: [], memory: '', mood: '' }
  const free = freeTimePrompt({ chat, now: new Date(), idleMinutes: 60 })
  const friend = friendPrompt({ chat, items: [{ text: '继续刷吧，不用跟我汇报', name: '小明' }], transport: 'QQ' })
  const wake = wakePrompt({ chat, intent: '继续刷视频', now: new Date() })
  assert.match(SYSTEM_RULES, /Staying silent only means no chat message/)
  assert.match(SYSTEM_RULES, /keep going through multiple steps or items/)
  assert.match(friend, /Staying silent \(\[不回\]\) only decides whether to send a chat message/)
  assert.match(friend, /keep going through multiple steps or items/)
  assert.match(friend, /Recording the mood note does not mean you have to stop/)
  assert.match(free, /pick one or more, or none/)
  assert.match(free, /take several steps and several items/)
  assert.match(free, /pick it up and carry it on with tools/)
  assert.match(wake, /recording the mood is not a signal to stop/)
})

test('tools refuse when the session belongs to no conversation', async () => {
  const { core, ctx } = await setup()
  const exec = { agent: { session: { id: 'elsewhere' } } }
  const note = ctx.toolsMap.get('ouk_note')
  const result = await note.execute({ kind: 'mood', text: 'x' }, exec)
  assert.equal(result.ok, false)
  await core.stop()
})

test('ouk_rpc is described by the adapter and lets a friend read but not write', async () => {
  const { core, conversation, ctx, exec } = await setup()
  let seenContext = null
  await core.attachAdapter({
    id: 'fake',
    displayName: 'Fake',
    capabilities: { rpc: true },
    rpcHelp: 'get_config(key) -> value',
    rpcCall: async (method, params, context) => {
      seenContext = context
      return { method, params }
    },
  })
  const tool = ctx.toolsMap.get('ouk_rpc')
  assert.ok(tool)
  assert.match(tool.description, /get_config\(key\) -> value/)
  assert.match(tool.description, /Fake \(fake\)/)

  const read = await tool.execute({ method: 'get_config', params: ['displayname'] }, exec)
  assert.equal(read.ok, true)
  assert.match(read.text, /get_config/)
  assert.match(read.text, /displayname/)
  assert.equal(seenContext.conversation.key, conversation.key)

  const write = await tool.execute({ method: 'send_msg', params: [1, 2, 'hi'] }, exec)
  assert.equal(write.ok, false)
  assert.match(write.text, /only the owner/)
  await core.stop()
})

test('transcripts show a quote and the files that came with a message', async () => {
  const { formatTranscript } = await import('../lib/persona.js')
  const chatRecord = [
  '[群聊的聊天记录]',
  `甲: ${'这是一段很长的前文内容，用来说明引用聊天记录不应该只显示开头的一小段。'.repeat(3)}`,
  '乙: 中间还有一句补充说明',
  '乙: 最后的关键一句不能被截断',
].join('\n')
  const chat = {
    history: [
      { role: 'friend', ts: 1700000000, name: '小明', text: '看这个', quote: { text: '昨天的图', author: '我' }, attachments: [{ path: '/w/inbox/cat.jpg', name: 'cat.jpg' }] },
      { role: 'friend', ts: 1700000001, name: '工具机器人', isBot: true, text: '我可以查天气' },
      { role: 'friend', ts: 1700000002, name: '小明', text: '看聊天记录', quote: { author: '甲', text: chatRecord } },
    ],
  }
  const text = formatTranscript(chat)
  assert.match(text, /quoting 我: 昨天的图/)
  assert.match(text, /最后的关键一句不能被截断/)
  assert.match(text, /files: cat\.jpg/)
  assert.match(text, /工具机器人 \[bot\]: 我可以查天气/)
})

test('ouk_tag stores short labels and rejects punctuation', async () => {
  const { core, conversation, ctx, exec } = await setup()
  const tag = ctx.toolsMap.get('ouk_tag')
  const resolved = core.resolvePerson({ adapterId: 'loopback', address: 'tag@x', name: '小明' })
  conversation.personId = resolved.personId
  const person = core.person(resolved.personId)
  const added = await tag.execute({ action: 'add', tags: ['学生', '喜欢猫'] }, exec)
  assert.equal(added.ok, true)
  assert.deepEqual(person.tags, ['学生', '喜欢猫'])
  const { buildPromptMemory } = await import('../lib/memory-ops.js')
  assert.match(buildPromptMemory({ person }).text, /\[Tags\] 学生, 喜欢猫/)
  await tag.execute({ action: 'remove', tag: '学生' }, exec)
  assert.deepEqual(person.tags, ['喜欢猫'])
  const bad = await tag.execute({ action: 'add', tag: '喜欢,猫' }, exec)
  assert.equal(bad.ok, false)
  assert.deepEqual(person.tags, ['喜欢猫'])
  const tooLong = await tag.execute({ action: 'add', tag: 'x'.repeat(17) }, exec)
  assert.equal(tooLong.ok, false)
  const listed = await tag.execute({ action: 'list' }, exec)
  assert.match(listed.text, /喜欢猫/)
  await core.stop()
})
