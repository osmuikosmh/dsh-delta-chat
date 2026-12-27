import assert from 'node:assert/strict'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { createInteractions, installInteractionBridges } = await import('../lib/interactions.js')
const { OukCore } = await import('../lib/core.js')
const { Engine } = await import('../lib/engine.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')

const quiet = { logger: { warn() {} } }

function fakeModel(responses = []) {
  const calls = []
  const ctx = {
    calls,
    get: (name) => (name === 'llm'
      ? {
        stream(options) {
          calls.push(options)
          const next = responses.length ? responses.shift() : '{"ready":false,"reason":"没有回答"}'
          const text = typeof next === 'function' ? next(options) : next
          return (async function* gen() {
            if (text instanceof Error) throw text
            if (options.signal?.aborted) throw new Error('aborted')
            yield { type: 'text-delta', index: 0, text }
          })()
        },
      }
      : null),
  }
  return { ctx, calls }
}

function fakeCore({ owner = true } = {}) {
  const sent = []
  const audits = []
  const conversation = { key: 'loopback:c1', adapterId: 'loopback', chatId: 'c1', personId: 'p1', history: [] }
  const core = {
    sent,
    audits,
    conversation,
    audit: (event, data) => audits.push([event, data]),
    outbound: {
      say: async (target, texts) => {
        const list = (Array.isArray(texts) ? texts : [texts]).map(String).filter(Boolean)
        for (const text of list) sent.push({ chatId: target.chatId, text })
        return list.map((text, index) => ({ text, messageId: `m${sent.length + index + 1}` }))
      },
    },
    person: (id) => {
      if (id === 'p1') return { id: 'p1', isOwner: owner, isBot: false }
      if (id === 'p2') return { id: 'p2', isOwner: false, isBot: false }
      return null
    },
    conversationForSession: (id) => (id === 's1' ? conversation : null),
    defaultSelection: () => ({ provider: 'p', model: 'm', reasoningEffort: 'off' }),
    utilityFor: (selection) => selection,
    utilitySelection: () => ({ provider: 'p', model: 'm' }),
  }
  return { core, conversation, sent, audits }
}

async function waitFor(check, timeoutMs = 1500) {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('wait timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('a user question is sent to chat and the judge maps the reply to an option', async () => {
  const { core, conversation, sent } = fakeCore()
  const { ctx, calls } = fakeModel(['{"ready":true,"answers":[{"id":"q1","selected":["测试版"]}],"reason":"用户选择后一个"}'])
  const interactions = createInteractions({ ctx, core })
  const pending = interactions.askQuestion({
    conversation,
    request: {
      questions: [{
        id: 'q1',
        question: '要发布哪一个版本？',
        options: [{ label: '稳定版', description: '更稳' }, { label: '测试版', description: '带新功能' }],
      }],
    },
  })
  await waitFor(() => sent.length === 1)
  assert.match(sent[0].text, /要发布哪一个版本/)
  assert.match(sent[0].text, /稳定版/)
  assert.match(sent[0].text, /测试版/)

  const handled = await interactions.consume(conversation, { text: '我选后面那个', sender: { id: 'p1', isOwner: true } })
  assert.equal(handled, true)
  const answer = await pending
  assert.deepEqual(answer.answers[0], { id: 'q1', selected: ['测试版'] })
  assert.equal(calls.length, 1)
})

test('an exact option label answers a single question without calling the judge', async () => {
  const { core, conversation, sent } = fakeCore()
  const { ctx, calls } = fakeModel()
  const interactions = createInteractions({ ctx, core })
  const pending = interactions.askQuestion({
    conversation,
    request: {
      questions: [{
        id: 'q1',
        question: '选一个',
        options: [{ label: '甲' }, { label: '乙' }],
      }],
    },
  })
  await waitFor(() => sent.length === 1)
  assert.equal(await interactions.consume(conversation, { text: '乙', sender: { id: 'p1', isOwner: true } }), true)
  const answer = await pending
  assert.deepEqual(answer.answers, [{ id: 'q1', selected: ['乙'] }])
  assert.equal(calls.length, 0)
})

test('an owner tool confirmation asks in chat and accepts a model-interpreted yes', async () => {
  const { core, conversation, sent } = fakeCore()
  const { ctx, calls } = fakeModel(['{"choice":"approve","reason":"主人同意继续"}'])
  const interactions = createInteractions({ ctx, core })
  const pending = interactions.askToolConfirmation({
    conversation,
    tool: 'bash',
    args: { command: 'rm -rf ./tmp' },
    reason: '会删除工作区里的临时目录',
  })
  await waitFor(() => sent.length === 1)
  assert.match(sent[0].text, /rm -rf \.\/tmp/)
  assert.match(sent[0].text, /删除工作区/)
  assert.equal(await interactions.consume(conversation, { text: '嗯，小心点继续吧', sender: { id: 'p1', isOwner: true } }), true)
  assert.equal(await pending, true)
  assert.equal(calls.length, 1)
})

test('permission prompts only accept the owner and map consent to allowed-once', async () => {
  const { core, conversation, sent } = fakeCore()
  const { ctx, calls } = fakeModel(['{"choice":"approve","reason":"主人同意一次"}'])
  const interactions = createInteractions({ ctx, core })
  const pending = interactions.askPermission({
    conversation,
    request: { toolName: 'bash', reason: '需要执行一个写操作' },
  })
  await waitFor(() => sent.length === 1)
  assert.match(sent[0].text, /AI 请求权限/)
  assert.match(sent[0].text, /执行一次/)
  assert.equal(await interactions.consume(conversation, { text: '允许', sender: { id: 'p2', isOwner: false } }), false)
  assert.equal(interactions.has(conversation.key), true)
  assert.equal(await interactions.consume(conversation, { text: '这次可以，小心点', sender: { id: 'p1', isOwner: true } }), true)
  assert.equal(await pending, 'allowed-once')
  assert.equal(calls.length, 1)
})

test('pending interactions are serialized per conversation', async () => {
  const { core, conversation, sent } = fakeCore()
  const { ctx } = fakeModel()
  const interactions = createInteractions({ ctx, core })
  const first = interactions.askToolConfirmation({ conversation, tool: 'bash', args: { command: 'touch a' }, reason: '写文件' })
  const second = interactions.askPermission({ conversation, request: { toolName: 'bash', reason: '需要权限' } })
  await waitFor(() => sent.length === 1)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(sent.length, 1, 'the second prompt must wait for the first')
  assert.equal(await interactions.consume(conversation, { text: '确定', sender: { id: 'p1', isOwner: true } }), true)
  assert.equal(await first, true)
  await waitFor(() => sent.length === 2)
  assert.match(sent[1].text, /AI 请求权限/)
  assert.equal(await interactions.consume(conversation, { text: '拒绝', sender: { id: 'p1', isOwner: true } }), true)
  assert.equal(await second, 'rejected')
  assert.equal(interactions.has(conversation.key), false)
})

test('an aborted pending interaction is rejected and cleaned up', async () => {
  const { core, conversation, sent } = fakeCore()
  const { ctx } = fakeModel()
  const interactions = createInteractions({ ctx, core })
  const controller = new AbortController()
  const pending = interactions.askPermission({ conversation, request: { toolName: 'bash', reason: '测试' }, signal: controller.signal })
  await waitFor(() => sent.length === 1)
  controller.abort()
  await assert.rejects(pending, /aborted|请求已取消/)
  assert.equal(interactions.has(conversation.key), false)
})

test('the bridges reject friend permissions, use chat for owners and prepend the answerers', async () => {
  const { core } = fakeCore({ owner: false })
  const handlers = new Map()
  const ctx = {
    on: (name, fn, options) => {
      handlers.set(name, { fn, options })
      return () => {}
    },
  }
  const calls = []
  core.interactions = {
    askPermission: async (args) => { calls.push(['permission', args]); return 'allowed-once' },
    askQuestion: async (args) => { calls.push(['question', args]); return { answers: [{ id: 'q1', selected: ['甲'] }] } },
  }
  installInteractionBridges(ctx, core)
  assert.equal(handlers.get('approval/request').options.prepend, true)
  assert.equal(handlers.get('user-questions/request').options.prepend, true)

  let nextCalls = 0
  const next = async () => { nextCalls += 1; return 'unavailable' }
  const friendApproval = await handlers.get('approval/request').fn({ agent: { session: { id: 's1' } }, toolName: 'bash', reason: '写文件' }, next)
  assert.equal(friendApproval, 'rejected')
  assert.equal(calls.length, 0)
  assert.equal(nextCalls, 0)

  const approvalQuestion = {
    agent: { session: { id: 's1' } },
    questions: [{
      id: 'q1',
      question: '允许写文件吗？',
      intent: { kind: 'approval', approve: '允许', reject: '拒绝' },
    }],
  }
  const friendQuestion = await handlers.get('user-questions/request').fn(approvalQuestion, next)
  assert.deepEqual(friendQuestion, { answers: [{ id: 'q1', selected: ['拒绝'] }] })
  assert.equal(calls.length, 0)

  const genericQuestion = {
    agent: { session: { id: 's1' } },
    questions: [{ id: 'q1', question: '选哪个？', options: [{ label: '甲' }] }],
  }
  const friendGeneric = await handlers.get('user-questions/request').fn(genericQuestion, next)
  assert.deepEqual(friendGeneric, { answers: [{ id: 'q1', selected: ['甲'] }] })
  assert.deepEqual(calls.map((item) => item[0]), ['question'])
  assert.equal(nextCalls, 0)

  core.person = (id) => (id === 'p1' ? { id: 'p1', isOwner: true } : null)
  const ownerApproval = await handlers.get('approval/request').fn({ agent: { session: { id: 's1' } }, toolName: 'bash', reason: '写文件' }, next)
  assert.equal(ownerApproval, 'allowed-once')
  assert.deepEqual(calls.map((item) => item[0]), ['question', 'permission'])

  const ownerApprovalQuestion = await handlers.get('user-questions/request').fn(approvalQuestion, next)
  assert.deepEqual(ownerApprovalQuestion, { answers: [{ id: 'q1', selected: ['甲'] }] })
  assert.deepEqual(calls.map((item) => item[0]), ['question', 'permission', 'question'])

  const foreign = await handlers.get('approval/request').fn({ agent: { session: { id: 'other' } }, toolName: 'bash' }, next)
  assert.equal(foreign, 'unavailable')
  assert.equal(nextCalls, 1)
})

test('the engine consumes pending replies without starting a brain turn', async () => {
  const dir = tempDir('ouk-interactions-')
  process.env.DSH_HOME = dir
  const core = new OukCore(quiet)
  await core.start()
  await core.saveSettings({ groupWaitSeconds: 0 })
  const adapter = loopbackAdapter()
  await core.attachAdapter(adapter)
  let brainRuns = 0
  const consumed = []
  core.interactions = {
    has: () => true,
    pendingKind: () => 'tool-confirm',
    consume: async (conversation, { text, sender }) => {
      consumed.push({ text, senderId: sender?.id })
      return true
    },
  }
  const engine = new Engine(core, { brain: async () => { brainRuns += 1; return 'reply' }, gapMs: 0, logger: quiet.logger })
  engine.start()
  core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'c1', name: 'Chat' },
    sender: { id: 'u1', address: 'a@b', name: 'A' },
    message: { id: 'answer1', text: '确定', at: Date.now() },
  })
  await waitFor(() => consumed.length === 1)
  assert.deepEqual(consumed[0], { text: '确定', senderId: core.conversation('loopback', 'c1').personId })
  assert.equal(brainRuns, 0)
  assert.equal(adapter.sent.length, 0)
  const conversation = core.conversation('loopback', 'c1')
  assert.equal(conversation.history.at(-1).text, '确定')
  await engine.stop()
  await core.stop()
})
