import assert from 'node:assert/strict'
import test from 'node:test'

const { AgentBridge, endAgentTurn } = await import('../lib/agent-bridge.js')

function fakeCtx(created) {
  const agents = {
    create: async (options) => {
      created.push(options)
      return {
        agent: {
          id: 'sess-42',
          followup: async () => {},
          whenIdle: async () => {},
          cancel() {},
          on() { return () => {} },
          dispose: async () => {},
        },
        dispose: async () => {},
      }
    },
  }
  return {
    agents,
    get: (name) => (name === 'agents' ? agents : undefined),
    on: () => () => {},
  }
}

test('a bridge starts a session and passes the chosen model + effort', async () => {
  const created = []
  let sessionId = null
  const bridge = new AgentBridge(fakeCtx(created), {
    selection: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    systemPrompt: '你是谁',
    onSession: (id) => { sessionId = id },
  })
  await bridge.ensure()
  assert.equal(created.length, 1)
  assert.equal(created[0].agentOptions.provider, 'p')
  assert.equal(created[0].agentOptions.model, 'm')
  assert.equal(created[0].agentOptions.reasoningEffort, 'high')
  assert.equal(sessionId, 'sess-42')
})

test('a bridge can pin approval to ask while keeping the chosen sandbox preset', async () => {
  const policies = []
  const presets = {
    set: (session, name) => { if (!session?.id) throw new Error('session missing'); if (name !== 'danger-full-access') throw new Error('wrong preset') },
    current: () => 'danger-full-access',
  }
  const approval = { setPolicy: (agent, policy) => policies.push([agent.id, policy]) }
  const agents = {
    create: async (options) => {
      const agent = {
        id: 'sess-approval',
        session: { id: 'sess-approval' },
        followup: async () => {},
        whenIdle: async () => {},
        cancel() {},
        on() { return () => {} },
        dispose: async () => {},
      }
      await options.setup({}, agent)
      return { agent, dispose: async () => {} }
    },
  }
  const ctx = {
    agents,
    get: (name) => (name === 'agents' ? agents : name === 'permissionPresets' ? presets : name === 'approval' ? approval : undefined),
    on: () => () => {},
  }
  const bridge = new AgentBridge(ctx, { systemPrompt: '你是谁', approvalPolicy: 'ask' })
  await bridge.ensure()
  assert.deepEqual(policies, [['sess-approval', 'ask']])
})

test('a fresh bridge records approval policy in the session without injecting a policy notice', async () => {
  const appended = []
  let injected = 0
  const presets = { set() {}, current: () => 'danger-full-access' }
  const agents = {
    create: async (options) => {
      const agent = {
        id: 'sess-append',
        session: { id: 'sess-append', append: (type, data) => appended.push([type, data]) },
        inject() { injected += 1 },
        followup: async () => {},
        whenIdle: async () => {},
        cancel() {},
        on() { return () => {} },
        dispose: async () => {},
      }
      await options.setup({}, agent)
      return { agent, dispose: async () => {} }
    },
  }
  const ctx = {
    agents,
    get: (name) => (name === 'agents' ? agents : name === 'permissionPresets' ? presets : undefined),
    on: () => () => {},
  }
  const bridge = new AgentBridge(ctx, { systemPrompt: '你是谁', approvalPolicy: 'ask' })
  await bridge.ensure()
  assert.deepEqual(appended, [['approval/policy', { policy: 'ask' }]])
  assert.equal(injected, 0)
})

test('a dynamic agent preset is resolved and switching it starts a new session', async () => {
  const created = []
  let disposed = 0
  let wanted = 'chat'
  const agents = {
    create: async (options) => {
      created.push(options)
      return {
        agent: {
          id: `sess-${created.length}`,
          followup: async () => {},
          whenIdle: async () => {},
          cancel() {},
          on() { return () => {} },
          dispose: async () => {},
        },
        dispose: async () => { disposed += 1 },
      }
    },
  }
  const presets = {
    resolve: async (id) => ({ id: id || 'standard' }),
    mount: async () => {},
  }
  const ctx = {
    agents,
    get: (name) => (name === 'agents' ? agents : name === 'agentPresets' ? presets : undefined),
    on: () => () => {},
  }
  const bridge = new AgentBridge(ctx, {
    preset: () => wanted,
    systemPrompt: '你是谁',
  })
  await bridge.ensure()
  assert.equal(created.length, 1)
  assert.equal(created[0].meta.agentPreset, 'chat')
  await bridge.ensure()
  assert.equal(created.length, 1, 'an unchanged preset reuses the session')
  wanted = 'minimal'
  await bridge.ensure()
  assert.equal(created.length, 2, 'a changed preset starts a new session')
  assert.equal(created[1].meta.agentPreset, 'minimal')
  assert.equal(disposed, 1)
})

test('steer injects only while the agent is running', async () => {
  const steered = []
  let status = 'idle'
  const agent = {
    id: 'sess-steer',
    get status() { return status },
    followup: async () => {},
    steer: (message) => { steered.push(message) },
    whenIdle: async () => {},
    cancel() {},
    on() { return () => {} },
    dispose: async () => {},
  }
  const agents = { create: async () => ({ agent, dispose: async () => {} }) }
  const ctx = {
    agents,
    get: (name) => (name === 'agents' ? agents : undefined),
    on: () => () => {},
  }
  const bridge = new AgentBridge(ctx, { systemPrompt: '你是谁' })
  await bridge.ensure()
  assert.equal(bridge.steer('提前说'), false)
  bridge.busy = true
  status = 'running'
  assert.equal(bridge.steer('提前说'), true)
  assert.equal(steered.length, 1)
  assert.equal(steered[0].role, 'user')
  assert.equal(steered[0].content[0].text, '提前说')
})


test('a successful tool result resets the consecutive failure breaker', async () => {
  const cancelled = []
  let sessionEvent = null
  const agent = {
    id: 'sess-tool-loop',
    followup: async () => {},
    whenIdle: async () => {},
    cancel: (options) => { cancelled.push(options) },
    on() { return () => {} },
    dispose: async () => {},
  }
  const agents = { create: async () => ({ agent, dispose: async () => {} }) }
  const ctx = {
    agents,
    get: (name) => (name === 'agents' ? agents : undefined),
    on: (name, handler) => {
      if (name === 'session/event') sessionEvent = handler
      return () => {}
    },
  }
  const bridge = new AgentBridge(ctx, { systemPrompt: '你是谁' })
  await bridge.ensure()
  const call = (id) => sessionEvent({ id: 'sess-tool-loop' }, {
    type: 'tool/call',
    data: { name: 'web_fetch', callId: id, arguments: '{}' },
  })
  const result = (id, isError) => sessionEvent({ id: 'sess-tool-loop' }, {
    type: 'tool/result',
    data: { message: { toolCallId: id, isError } },
  })
  call('c1'); result('c1', true)
  call('c2'); result('c2', true)
  assert.equal(bridge.toolFailStreak, 2)
  assert.ok(!bridge.breakerReason)
  call('c3'); result('c3', false)
  assert.equal(bridge.toolFailStreak, 0)
  assert.ok(!bridge.breakerReason)
  assert.deepEqual(cancelled, [])
})

test('three consecutive failed calls of one tool still trip the breaker', async () => {
  const cancelled = []
  let sessionEvent = null
  const agent = {
    id: 'sess-tool-loop-hard',
    followup: async () => {},
    whenIdle: async () => {},
    cancel: (options) => { cancelled.push(options) },
    on() { return () => {} },
    dispose: async () => {},
  }
  const agents = { create: async () => ({ agent, dispose: async () => {} }) }
  const ctx = {
    agents,
    get: (name) => (name === 'agents' ? agents : undefined),
    on: (name, handler) => {
      if (name === 'session/event') sessionEvent = handler
      return () => {}
    },
  }
  const bridge = new AgentBridge(ctx, { systemPrompt: '你是谁' })
  await bridge.ensure()
  for (const id of ['c1', 'c2', 'c3']) {
    sessionEvent({ id: 'sess-tool-loop-hard' }, {
      type: 'tool/call',
      data: { name: 'web_fetch', callId: id, arguments: '{}' },
    })
    sessionEvent({ id: 'sess-tool-loop-hard' }, {
      type: 'tool/result',
      data: { message: { toolCallId: id, isError: true } },
    })
  }
  assert.equal(bridge.breakerReason, 'tool-loop:web_fetchx3')
  assert.deepEqual(cancelled, [{ kind: 'user' }])
})

test('a live session follows a changed global model and effort', async () => {
  const created = []
  const selected = []
  const agent = {
    id: 'sess-42',
    model: {
      current: () => selected.at(-1) || null,
      select: (value) => { selected.push({ ...value }) },
    },
    followup: async () => {},
    whenIdle: async () => {},
    cancel() {},
    on() { return () => {} },
    dispose: async () => {},
  }
  const agents = {
    create: async (options) => {
      created.push(options)
      await options.setup?.({}, agent)
      return { agent, dispose: async () => {} }
    },
  }
  const ctx = {
    agents,
    get: (name) => (name === 'agents' ? agents : undefined),
    on: () => () => {},
  }
  let selection = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const bridge = new AgentBridge(ctx, {
    selection: () => selection,
    systemPrompt: '你是谁',
  })
  await bridge.ensure()
  assert.deepEqual(selected[0], { provider: 'p', model: 'm', reasoningEffort: 'high' })
  selection = { provider: 'q', model: 'n', reasoningEffort: 'low' }
  await bridge.ensure()
  assert.equal(created.length, 1, 'a model change reuses the current session')
  assert.deepEqual(selected.at(-1), { provider: 'q', model: 'n', reasoningEffort: 'low' })
})

test('a resumed session applies the current global model over its saved choice', async () => {
  const selected = []
  const resumed = []
  const agent = {
    id: 'sess-old',
    model: {
      current: () => ({ provider: 'old', model: 'old', reasoningEffort: 'low' }),
      select: (value) => { selected.push({ ...value }) },
    },
    followup: async () => {},
    whenIdle: async () => {},
    cancel() {},
    on() { return () => {} },
    dispose: async () => {},
  }
  const agents = {
    create: async () => { throw new Error('resume should be used') },
    resume: async (options) => {
      resumed.push(options)
      await options.setup?.({}, agent)
      return { agent, dispose: async () => {} }
    },
  }
  const ctx = {
    agents,
    get: (name) => (name === 'agents' ? agents : undefined),
    on: () => () => {},
  }
  const bridge = new AgentBridge(ctx, {
    resumeId: 'sess-old',
    resumeTurns: 2,
    selection: { provider: 'new', model: 'fresh', reasoningEffort: 'high' },
    systemPrompt: '你是谁',
  })
  await bridge.ensure()
  assert.equal(resumed.length, 1)
  assert.deepEqual(selected[0], { provider: 'new', model: 'fresh', reasoningEffort: 'high' })
})

test('endAgentTurn marks the bridge that owns the session without aborting it', async () => {
  let cancelled = []
  const agent = {
    id: 'sess-end',
    followup: async () => {},
    whenIdle: async () => {},
    cancel: (options) => { cancelled.push(options) },
    on() { return () => {} },
    dispose: async () => {},
  }
  const agents = {
    create: async () => ({ agent, dispose: async () => {} }),
  }
  const ctx = {
    agents,
    get: (name) => (name === 'agents' ? agents : undefined),
    on: () => () => {},
  }
  const bridge = new AgentBridge(ctx, { systemPrompt: '你是谁' })
  await bridge.ensure()
  assert.equal(endAgentTurn('sess-end'), 'empty')
  assert.equal(cancelled.length, 0)
  bridge.midDelivered = 1
  assert.equal(endAgentTurn('sess-end'), 'ended')
  assert.equal(bridge.turnEnded, true)
  assert.ok(!bridge.cancelled)
  assert.deepEqual(cancelled, [])
  assert.equal(endAgentTurn('not-a-chat'), 'missing')
  await bridge.dispose()
  assert.equal(endAgentTurn('sess-end'), 'missing')
})
