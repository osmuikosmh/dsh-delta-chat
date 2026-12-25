import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from '../../../test/tmp.mjs'

const { DeltaChatAdapter } = await import('../lib/adapter.js')
const { OukCore } = await import('../../../lib/core.js')

async function makeAdapter(calls = {}) {
  const home = tempDir('ouk-delta-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  await core.setAdapterEnabled('delta-chat', true)
  const transports = [{ addr: 'me@relay-a.org' }, { addr: 'me@relay-b.org' }]
  const rpc = {
    transports,
    contacts: [{ id: 1, address: 'boss@relay-a.org', name: 'boss', fingerprint: 'A'.repeat(40) }],
    calls: [],
    async call(method, params) {
      this.calls.push([method, params])
      calls[method]?.(params)
      if (method === 'list_transports') return this.transports
      if (method === 'get_contacts') return this.contacts
      if (method === 'add_transport_from_qr') {
        this.transports.push({ addr: `me@${String(params[1]).split('//')[1]}` })
        return true
      }
      if (method === 'delete_messages' || method === 'move_messages' || method === 'batch_set_config') return true
      if (calls[method]) return calls[method](params)
      throw new Error(`unexpected ${method}`)
    },
  }
  const adapter = new DeltaChatAdapter({ core, dataDir: path.join(home, 'delta'), logger: { warn() {} }, createRpc: () => rpc })
  adapter.rpc = rpc
  adapter.accountId = 1
  adapter.addr = 'me@relay-a.org'
  return { core, adapter, rpc }
}

test('relays lists transports and marks the current address', async () => {
  const { adapter } = await makeAdapter()
  const list = await adapter.relays()
  assert.deepEqual(list.map((item) => item.current), [true, false])
  assert.equal(list[1].host, 'relay-b.org')
})

test('relayAdd refuses duplicates and asks the relay for a new address', async () => {
  const { adapter, rpc } = await makeAdapter()
  await assert.rejects(() => adapter.relayAdd('relay-a.org'), /已经在 relay-a.org 上有地址/)
  const added = await adapter.relayAdd('https://relay-c.org/')
  assert.equal(added.addr, 'me@relay-c.org')
  assert.ok(rpc.calls.some(([method, params]) => method === 'add_transport_from_qr' && String(params[1]).includes('relay-c.org')))
})

test('relaySet warns about unknown addresses and switches the current one', async () => {
  const { adapter } = await makeAdapter()
  await assert.rejects(() => adapter.relaySet('nobody@relay-z.org'), /没有/)
  await adapter.relaySet('me@relay-b.org')
  assert.equal(adapter.addr, 'me@relay-b.org')
})

test('contacts and message ops call the right RPC', async () => {
  const { adapter, rpc } = await makeAdapter()
  const contacts = await adapter.contacts()
  assert.equal(contacts[0].address, 'boss@relay-a.org')
  await adapter.deleteMessages({}, ['7', '8'])
  await adapter.moveMessages({}, ['9'], '3')
  assert.deepEqual(rpc.calls.find(([method]) => method === 'delete_messages')[1], [1, [7, 8]])
  assert.deepEqual(rpc.calls.find(([method]) => method === 'move_messages')[1], [1, [9], 3])
})

test('core bindOwner promotes one person and demotes the rest', async () => {
  const { core } = await makeAdapter()
  const first = core.bindOwner({ adapterId: 'delta-chat', address: 'boss@relay-a.org', fingerprint: 'a'.repeat(40) })
  assert.equal(first.isOwner, true)
  assert.deepEqual(first.fingerprints, ['A'.repeat(40)])
  const other = core.resolvePerson({ adapterId: 'delta-chat', address: 'friend@relay-a.org' })
  core.bindOwner({ adapterId: 'delta-chat', address: 'friend@relay-a.org' })
  assert.equal(core.person(other.personId).isOwner, true)
  assert.equal(core.person(first.id).isOwner, false)
  assert.equal(core.ownerPerson().identities[0].address, 'friend@relay-a.org')
})

test('send keeps newlines inside one message: splitting is the core decision', async () => {
  const { adapter, rpc } = await makeAdapter({
    misc_send_text_message: () => 77,
  })
  const result = await adapter.send({ chatId: '42' }, { text: '准备一下\n\n然后开工' })
  assert.equal(result.messageId, 77)
  assert.equal(rpc.calls.length, 1, 'one send() is one message, never several')
  assert.deepEqual(rpc.calls[0], ['misc_send_text_message', [1, 42, '准备一下\n\n然后开工']])
})
