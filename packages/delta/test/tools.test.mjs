import assert from 'node:assert/strict'
import test from 'node:test'

const { DeltaChatAdapter } = await import('../lib/adapter.js')
const { describeContacts } = await import('../lib/adapter.js')

function fakeCore() {
  return {
    root: '/tmp/ouk-test',
    audit() {},
    logger: { warn() {} },
    conversationForSession: () => ({ chatId: '42' }),
  }
}

function adapterWith(rpc) {
  const adapter = new DeltaChatAdapter({ core: fakeCore(), config: {}, dataDir: '/tmp/ouk-delta-test' })
  adapter.accountId = 7
  adapter.addr = 'me@chatmail.uk'
  adapter.rpc = rpc
  adapter.running = true
  return adapter
}

test('relay tool lists and adds addresses through the adapter', async () => {
  const calls = []
  const rpc = {
    async call(method, params) {
      calls.push([method, params])
      if (method === 'list_transports') return [{ addr: 'me@chatmail.uk' }, { addr: 'alt@nine.testrun.org' }]
      if (method === 'add_transport_from_qr') return true
      return null
    },
  }
  const adapter = adapterWith(rpc)
  const [relay] = createTools(adapter)
  const listed = await relay.execute({ action: 'list' }, {})
  assert.match(listed.text, /● me@chatmail\.uk/)
  assert.match(listed.text, /○ alt@nine\.testrun\.org/)
  const added = await relay.execute({ action: 'add', target: 'nine.testrun.org' }, {})
  assert.equal(added.ok, false, 'already on that host')
  assert.match(added.text, /已经在/)
})

test('delete tool maps ids and reports the count', async () => {
  const calls = []
  const adapter = adapterWith({
    async call(method, params) { calls.push([method, params]); return null },
  })
  const tools = createTools(adapter)
  const del = tools.find((tool) => tool.name === 'ouk_delete')
  const result = await del.execute({ messageIds: [11, '12'], chatId: '42' }, {})
  assert.equal(result.ok, true)
  assert.match(result.text, /2 条/)
  assert.deepEqual(calls[0], ['delete_messages', [7, [11, 12]]])
})

test('send_file refuses a missing file before touching the transport', async () => {
  const adapter = adapterWith({ async call() { throw new Error('should not be called') } })
  const tool = createTools(adapter).find((item) => item.name === 'ouk_send_file')
  const result = await tool.execute({ path: '/nonexistent/x.png', chatId: '42' }, {})
  assert.equal(result.ok, false)
  assert.match(result.text, /没有这个文件/)
})

test('contacts are one line each', () => {
  const text = describeContacts([{ id: 1, name: '小明', address: 'a@x' }, { id: 2, address: 'b@y' }])
  assert.match(text, /2 contacts/)
  assert.match(text, /小明\ta@x/)
})

function createTools(adapter) {
  return adapter.tools()
}

test('members and reactions go through adapter methods', async () => {
  const calls = []
  const adapter = adapterWith({
    async call(method, params) {
      calls.push([method, params])
      if (method === 'get_full_chat_by_id') return { memberIds: [3, 4] }
      if (method === 'get_contact') return { name: '小明', address: 'x@y' }
      return true
    },
  })
  const tools = createTools(adapter)
  const members = tools.find((tool) => tool.name === 'ouk_members')
  const listed = await members.execute({ chatId: '42' }, {})
  assert.match(listed.text, /2 个成员/)
  assert.match(listed.text, /小明/)

  const react = tools.find((tool) => tool.name === 'ouk_react')
  const result = await react.execute({ messageId: 99, emoji: '👍', chatId: '42' }, {})
  assert.equal(result.ok, true)
  assert.deepEqual(calls.at(-1), ['send_reaction', [7, 99, '👍']])
})

test('move asks for a new relay and makes it the default', async () => {
  const calls = []
  const adapter = adapterWith({
    async call(method, params) {
      calls.push([method, params])
      if (method === 'list_transports') {
        return params[0] === 7 && calls.filter(([m]) => m === 'add_transport_from_qr').length ? [{ addr: 'me@chatmail.uk' }, { addr: 'new@nine.testrun.org' }] : [{ addr: 'me@chatmail.uk' }]
      }
      return null
    },
  })
  const move = adapter.commands().find((command) => command.name === 'move')
  const answer = await move.run({ arg: 'nine.testrun.org' })
  assert.match(answer, /new@nine\.testrun\.org/)
  assert.ok(calls.some(([method]) => method === 'batch_set_config'))
})

test('chat list maps entries and items, newest first', async () => {
  const adapter = adapterWith({
    async call(method) {
      if (method === 'get_chatlist_entries') return [10, 11]
      if (method === 'get_chatlist_items_by_entries') return {
        10: { id: 10, name: 'Saved messages', isSelfTalk: true, freshMessageCounter: 0 },
        11: { id: 11, name: '小明', freshMessageCounter: 3, summaryText: '在吗' },
      }
      return null
    },
  })
  const list = await adapter.chatList()
  assert.equal(list.length, 2)
  assert.equal(list[1].name, '小明')
  assert.equal(list[1].unread, 3)
  assert.equal(list[0].selfTalk, true)
})
