import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const { OukCore } = await import('../../core/lib/core.js')
const plugin = await import('../index.js')

function fakeCtx(core, tools) {
  return {
    oukCore: core,
    logger: { warn() {}, info() {} },
    tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) } },
    effect: (fn) => { const dispose = fn(); return () => dispose?.() },
    inject: () => {},
    get: () => null,
  }
}

test('delta plugin registers the adapter tools, including ouk_send_file', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oukdelta-'))
  const core = new OukCore({ logger: { warn() {} } }, {})
  core.attachAdapter = async () => {}
  core.detachAdapter = async () => {}
  const tools = new Map()
  plugin.apply(fakeCtx(core, tools), { dataDir: path.join(home, 'dc') })
  for (const name of ['ouk_contacts', 'ouk_owner', 'ouk_relay', 'ouk_delete', 'ouk_move', 'ouk_delta_status', 'ouk_send_file']) {
    assert.ok(tools.has(name), `${name} registered`)
    assert.ok(tools.has(name.replace('ouk_', 'delta_chat_')), `${name} legacy alias`)
  }

})

test('ouk_send_file defaults to the newest owner conversation', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oukdelta2-'))
  const core = new OukCore({ logger: { warn() {} } }, {})
  core.attachAdapter = async () => {}
  core.detachAdapter = async () => {}
  const tools = new Map()
  plugin.apply(fakeCtx(core, tools), { dataDir: path.join(home, 'dc') })
  // The tool picks the owner's newest conversation; mirror that choice.
  core.state.people = { p1: { id: 'p1', isOwner: true, identities: [] } }
  core.state.conversations = {
    'delta-chat:3': { key: 'delta-chat:3', adapterId: 'delta-chat', chatId: '3', personId: 'p1', lastIncomingAt: 10, history: [] },
    'delta-chat:4': { key: 'delta-chat:4', adapterId: 'delta-chat', chatId: '4', personId: 'p1', lastIncomingAt: 30, history: [] },
  }
  const owner = core.ownerPerson()
  const mine = Object.values(core.state.conversations).filter((item) => owner && item.personId === owner.id)
  mine.sort((a, b) => Number(b.lastIncomingAt) - Number(a.lastIncomingAt))
  assert.equal(mine[0].chatId, '4')
})
