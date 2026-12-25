import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from '../../../test/tmp.mjs'

const { DeltaChatAdapter } = await import('../lib/adapter.js')
const { OukCore } = await import('../../../lib/core.js')
const { Engine } = await import('../../../lib/engine.js')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A fake Delta Chat core: one account, one transport, one waiting message.
 * Everything else answers "fine", and send_msg is recorded. This lets the real
 * adapter code path (poll loop -> #handle -> core.receiveMessage -> engine ->
 * adapter.send) run end to end without touching the network.
 */
function fakeRpc() {
  const sent = []
  const typing = []
  let delivered = false
  const message = {
    id: 1,
    chatId: 5,
    text: '在吗',
    timestamp: Math.floor(Date.now() / 1000),
    sender: { address: 'friend@relay.test', name: 'friend' },
    isInfo: false,
    fromId: 7,
    state: 26,
  }
  return {
    sent,
    typing,
    async start() {},
    async stop() {},
    async call(method, params = []) {
      switch (method) {
        case 'start_io': return true
        case 'get_all_accounts': return [{ id: 1, addr: 'me@relay.test' }]
        case 'get_account_info': return { kind: 'Configured', addr: 'me@relay.test' }
        case 'list_transports': return [{ addr: 'me@relay.test' }]
        case 'batch_set_config': case 'set_config': return true
        case 'get_chat_securejoin_qr_code': return 'OPENPGP4FPR:ABC?x=1&a=me%40relay.test'
        case 'get_config': return 'me@relay.test'
        case 'get_next_msgs': {
          if (!delivered) { delivered = true; return [1] }
          await sleep(50)
          return []
        }
        case 'get_messages': return params[1].map((id) => ({ ...message, id }))
        case 'get_full_chat_by_id': return { name: 'friend', chatType: 'Single', contactIds: [7] }
        case 'get_message_files': return []
        case 'markseen_msgs': return true
        case 'send_chat_typing': typing.push(params); return true
        case 'send_msg': sent.push({ chatId: params[1], text: params[2]?.text }); return 100 + sent.length
        case 'misc_send_text_message': sent.push({ chatId: params[1], text: params[2] }); return 200 + sent.length
        default: return true
      }
    },
  }
}

test('a Delta Chat message flows through the adapter, the core and back out', async () => {
  const home = tempDir('ouk-e2e-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  await core.setAdapterEnabled('delta-chat', true)
  const rpc = fakeRpc()
  const adapter = new DeltaChatAdapter({ core, dataDir: path.join(home, 'delta'), logger: { warn() {} }, createRpc: () => rpc })
  adapter.config = { pollIntervalMs: 50 }
  await core.attachAdapter(adapter)

  const seen = []
  const engine = new Engine(core, {
    brain: async (msg) => { seen.push(msg.message.text); return '在的' },
    gapMs: 0,
    logger: { warn() {} },
  })
  engine.start()

  const started = Date.now()
  while (!rpc.sent.length && Date.now() - started < 5000) await sleep(50)
  await sleep(200)
  engine.stop()
  await core.detachAdapter('delta-chat').catch(() => {})

  assert.deepEqual(seen, ['在吗'])
  assert.equal(rpc.sent.length, 1)
  assert.equal(rpc.sent[0].text, '在的')
  assert.equal(adapter.addr, 'me@relay.test')
  const conversation = core.conversation('delta-chat', '5')
  assert.ok(conversation)
  assert.equal(conversation.history.at(-1).role, 'me')
  assert.equal(core.state.people[conversation.personId].identities[0].address, 'friend@relay.test')
})
