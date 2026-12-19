import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')

const quiet = { logger: { warn() {} } }

/** Every test gets its own DSH_HOME, so state files never overlap. */
function freshHome() {
  const dir = tempDir('ouk-core-')
  process.env.DSH_HOME = dir
  return dir
}

test('attachAdapter starts the adapter and reports it up', async () => {
  freshHome()
  const c = new OukCore(quiet)
  await c.start()
  let started = 0
  const status = await c.attachAdapter({
    id: 'echo',
    displayName: 'Echo',
    capabilities: { files: true },
    async start() { started += 1 },
  })
  assert.equal(started, 1)
  assert.equal(status.state, 'up')
  assert.equal(c.capabilities('echo').files, true)
  assert.equal(c.capabilities('echo').typing, false)
  await c.stop()
})

test('incoming messages request a workspace title refresh', async () => {
  freshHome()
  const c = new OukCore(quiet)
  await c.start()
  const seen = []
  c.workspaceTitleHook = async (personId) => { seen.push(personId) }
  const message = c.receiveMessage({
    adapterId: 'echo',
    chat: { id: 'c1', name: 'Demo' },
    sender: { id: 'u1', address: 'a@b', name: 'A' },
    message: { id: 'm1', text: 'hello', at: 123 },
  })
  await Promise.resolve()
  assert.equal(message.personId, c.conversation('echo', 'c1').personId)
  assert.deepEqual(seen, [message.personId])
  await c.stop()
})

test('a failing adapter does not take the core down', async () => {
  freshHome()
  const c = new OukCore(quiet)
  await c.start()
  const status = await c.attachAdapter({ id: 'broken', async start() { throw new Error('no login') } })
  assert.equal(status.state, 'down')
  assert.match(status.error, /no login/)
  assert.equal(c.running, true)
  await c.stop()
})

test('receiveMessage normalizes, dedupes and notifies handlers once', async () => {
  freshHome()
  const c = new OukCore(quiet)
  await c.start()
  const seen = []
  c.onMessage((msg) => seen.push(msg))
  const event = {
    adapterId: 'echo',
    chat: { id: 'c1', name: 'Demo' },
    sender: { id: 'u1', address: 'a@b', name: 'A' },
    message: { id: 'm1', text: 'hello', at: 123 },
  }
  const first = c.receiveMessage(event)
  assert.equal(first.message.text, 'hello')
  assert.equal(first.chat.isGroup, false)
  assert.equal(first.message.at, 123)
  const second = c.receiveMessage(event)
  assert.equal(second, null)
  assert.equal(seen.length, 1)
  await c.stop()
})

test('resolvePerson is stable, owner-aware and linkable', async () => {
  freshHome()
  const c = new OukCore(quiet)
  await c.start()
  const a = c.resolvePerson({ adapterId: 'echo', address: 'x@y', name: 'X' })
  assert.equal(a.isOwner, false)
  assert.equal(a.known, false)
  const b = c.resolvePerson({ adapterId: 'echo', address: 'X@Y' })
  assert.equal(b.personId, a.personId)
  assert.equal(b.known, true)

  const owner = c.resolvePerson({ adapterId: 'echo', address: 'boss@y', fingerprint: 'AB CD' })
  c.state.people[owner.personId].isOwner = true
  const again = c.resolvePerson({ adapterId: 'echo', address: 'other@y', fingerprint: 'abcd' })
  assert.equal(again.personId, owner.personId)
  assert.equal(again.isOwner, true)

  c.linkIdentity({ personId: a.personId, adapterId: 'other-app', address: 'x@w' })
  const merged = c.resolvePerson({ adapterId: 'other-app', address: 'x@w' })
  assert.equal(merged.personId, a.personId)
  const fresh = c.resolvePerson({ adapterId: 'third-app', address: 'x@z' })
  assert.notEqual(fresh.personId, a.personId)
  await c.stop()
})

test('state survives a restart and the audit log is written', async () => {
  const home = freshHome()
  const c = new OukCore(quiet)
  await c.start()
  c.resolvePerson({ adapterId: 'echo', address: 'keep@me' })
  await c.save()
  await c.stop()

  const again = new OukCore(quiet)
  await again.start()
  const hit = again.resolvePerson({ adapterId: 'echo', address: 'keep@me' })
  assert.equal(hit.known, true)
  await again.stop()

  const audit = fs.readFileSync(path.join(home, 'ouk', 'audit.jsonl'), 'utf8')
  assert.match(audit, /core\.start/)
  assert.match(audit, /person\.create/)
})

test('receiveMessage without a chat id is refused', async () => {
  freshHome()
  const c = new OukCore(quiet)
  await c.start()
  assert.throws(() => c.receiveMessage({ adapterId: 'echo', message: { id: 1, text: 'x' } }), /chat\.id/)
  await c.stop()
})

test('a corrupt state.json is backed up and refuses to start empty', async () => {
  const home = tempDir('ouk-corrupt-')
  const root = path.join(home, 'ouk')
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, 'state.json'), '{"people": {oops')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await assert.rejects(() => core.start(), /拒绝用空状态启动/)
  const files = fs.readdirSync(root)
  assert.ok(files.some((name) => name.startsWith('state.json.corrupt-')), 'backup kept')
  assert.equal(fs.readFileSync(path.join(root, 'state.json'), 'utf8'), '{"people": {oops', 'original untouched')
})

test('an adapter attaching before start does not overwrite the saved state', async () => {
  const home = tempDir('ouk-preload-')
  const root = path.join(home, 'ouk')
  fs.mkdirSync(root, { recursive: true })
  const saved = { version: 3, people: { p1: { id: 'p1', name: '小明', identities: [] } }, conversations: {} }
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify(saved))
  process.env.DSH_HOME = home
  const { loopbackAdapter } = await import('./adapters/loopback.mjs')
  const core = new OukCore({ logger: { warn() {} } })
  // The delta plugin attaches its adapter while the plugin loads, i.e. before start().
  await core.attachAdapter(loopbackAdapter())
  await core.start()
  assert.equal(Object.keys(core.state.people).length, 1)
  const onDisk = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'))
  assert.equal(Object.keys(onDisk.people).length, 1)
  await core.stop()
})

test('an adapter attached before start begins once the state is loaded', async () => {
  const home = tempDir('ouk-order-')
  process.env.DSH_HOME = home
  const { loopbackAdapter } = await import('./adapters/loopback.mjs')
  const core = new OukCore({ logger: { warn() {} } })
  const adapter = loopbackAdapter()
  const status = await core.attachAdapter(adapter)
  assert.equal(status.state, 'waiting', 'not started against the empty state')
  await core.start()
  assert.equal(core.adapters.get('loopback')?.state, 'up')
  const delivered = []
  core.onMessage((message) => delivered.push(message))
  await core.stop()
})

test('messages that arrive before start are replayed once the engine subscribes', async () => {
  const home = tempDir('ouk-buffer-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  const first = core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'c1', name: '小明' },
    sender: { address: 'a@b', name: '小明' },
    message: { id: 1, text: '早' },
  })
  assert.equal(first, null)
  assert.equal(core.pendingMessages.length, 1)
  await core.start()
  const seen = []
  core.onMessage((message) => seen.push(message.message.text))
  assert.equal(core.flushPendingMessages(), 1)
  assert.deepEqual(seen, ['早'])
  await core.stop()
})

test('the master switch silences the core without touching data', async () => {
  const home = tempDir('ouk-switch-')
  process.env.DSH_HOME = home
  const { loopbackAdapter } = await import('./adapters/loopback.mjs')
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const adapter = loopbackAdapter()
  await core.attachAdapter(adapter)
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '小明' })
  core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'c1', name: '小明' },
    sender: { address: 'a@b', name: '小明' },
    message: { id: 1, text: '在吗' },
  })
  const before = conversation.history.length

  await core.setEnabled(false)
  assert.equal(core.enabled, false)
  assert.equal(core.adapters.get('loopback').state, 'disabled')
  const dropped = core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'c1', name: '小明' },
    sender: { address: 'a@b', name: '小明' },
    message: { id: 2, text: '还不在' },
  })
  assert.equal(dropped, null)
  assert.equal(core.conversation('loopback', 'c1').history.length, before)
  assert.equal(Object.keys(core.state.people).length > 0, true)

  await core.setEnabled(true)
  assert.equal(core.adapters.get('loopback').state, 'up')
  await core.stop()
})
