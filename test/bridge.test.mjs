import assert from 'node:assert/strict'
import test from 'node:test'

const { AgentBridge } = await import('../lib/agent-bridge.js')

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
