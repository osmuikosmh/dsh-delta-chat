import assert from 'node:assert/strict'
import test from 'node:test'

const { DeltaChatAdapter } = await import('../lib/adapter.js')

function makeAdapter(rpc) {
  const adapter = new DeltaChatAdapter({ core: { root: '/tmp/x', audit() {}, conversationForSession: () => null }, config: {}, dataDir: '/tmp/ouk-delta-cmd' })
  adapter.accountId = 7
  adapter.rpc = rpc
  return adapter
}

test('delta commands: relay list and delete map to adapter calls', async () => {
  const calls = []
  const adapter = makeAdapter({
    async call(method, params) {
      calls.push([method, params])
      if (method === 'list_transports') return [{ addr: 'me@chatmail.uk' }]
      if (method === 'delete_messages') return null
      return null
    },
  })
  const [relay, status, del] = adapter.commands()
  assert.equal(status.name, 'status')
  assert.match(status.description, /适配器/)
  const listed = await relay.run({ arg: 'list' })
  assert.match(listed, /me@chatmail\.uk/)
  const deleted = await del.run({ conversation: { chatId: '42' }, arg: '11 12' })
  assert.match(deleted, /删了 2 条/)
  assert.deepEqual(calls.at(-1), ['delete_messages', [7, [11, 12]]])
})

test('delta commands are owner-gated and delta-specific wording lives here', async () => {
  const adapter = makeAdapter({ async call() { return [] } })
  for (const command of adapter.commands()) {
    assert.equal(command.ownerOnly, true, `${command.name} should be owner-only`)
  }
  assert.equal(adapter.commands().some((command) => command.name === 'move'), false, 'move belongs to the kernel')
  const [relay] = adapter.commands()
  assert.match(await relay.run({ arg: '' }), /还没有地址/)
})

test('delta adapter declares its own command prefixes', () => {
  const adapter = makeAdapter({ async call() { return [] } })
  assert.deepEqual(adapter.commandPrefixes(), {
    kernel: ['/', '／'],
    adapter: ['//', '／／'],
  })
})
