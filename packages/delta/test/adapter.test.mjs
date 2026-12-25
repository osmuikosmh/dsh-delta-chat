import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { tempDir } from '../../../test/tmp.mjs'

const { OukCore } = await import('../../../lib/core.js')
const { Engine } = await import('../../../lib/engine.js')
const { DeltaChatAdapter } = await import('../lib/adapter.js')

const quiet = { logger: { warn() {}, info() {} } }

class FakeRpc extends EventEmitter {
  constructor({ messages = [], selfAddr = 'bot@x', group = false } = {}) {
    super()
    this.messages = messages
    this.selfAddr = selfAddr
    this.group = group
    this.calls = []
    this.sent = []
    this.polled = false
    this.running = false
    this.contacts = [
      { id: 2, address: 'friend@y', name: 'friend' },
      { id: 3, address: 'other@y', name: 'other', displayName: 'Other' },
    ]
    this.deletedContacts = []
  }

  async start() { this.running = true; return this }
  async stop() { this.running = false }

  async call(method, params = []) {
    this.calls.push([method, params])
    switch (method) {
      case 'get_all_accounts': return []
      case 'add_account': return 1
      case 'get_account_info': return { kind: 'Configured', addr: this.selfAddr }
      case 'list_transports': return [{ addr: this.selfAddr }]
      case 'batch_set_config': return null
      case 'get_chat_securejoin_qr_code': return `https://i.delta.chat/#XYZ&a=${this.selfAddr}`
      case 'start_io': return null
      case 'get_next_msgs': {
        if (!this.polled) {
          this.polled = true
          return this.messages.map((item) => item.id)
        }
        await new Promise((resolve) => setTimeout(resolve, 60))
        return []
      }
      case 'get_messages': {
        const id = params[1][0]
        return this.messages.filter((item) => item.id === id)
      }
      case 'get_full_chat_by_id': return {
        name: this.group ? 'Group' : 'boss',
        chatType: this.group ? 'Group' : 'Single',
        contactIds: this.group ? [2, 3] : [2],
      }
      case 'markseen_msgs': return null
      case 'send_chat_typing': return null
      case 'get_message': {
        const id = params[1]
        return this.messages.find((item) => item.id === id) || null
      }
      case 'download_full_message': return null
      case 'get_message_files': return []
      case 'get_contacts': return this.contacts
      case 'delete_contact': {
        this.deletedContacts.push(Number(params[1]))
        return null
      }
      case 'get_contact': {
        const id = Number(params[1])
        if (id === 2) return { name: 'friend', address: 'friend@y' }
        if (id === 3) return { name: 'other', address: 'other@y' }
        return null
      }
      case 'misc_send_text_message': {
        this.sent.push({ chatId: params[1], text: params[2] })
        return 900 + this.sent.length
      }
      case 'send_msg': {
        this.sent.push({ chatId: params[1], ...params[2] })
        return 950 + this.sent.length
      }
      case 'misc_send_msg': return 960
      case 'lookup_contact_id_by_addr': return 1
      default: return null
    }
  }
}

async function setup({ messages, selfAddr = 'bot@x', group = false, brain = async () => 'pong', displayName = '' } = {}) {
  const home = tempDir('ouk-delta-')
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('delta-chat', true)
  await core.saveSettings({ groupWaitSeconds: 0, groupSteerWaitSeconds: 0 })
  if (displayName) await core.saveSettings({ displayName })
  const engine = new Engine(core, { brain, gapMs: 0, logger: quiet.logger })
  engine.start()
  const rpc = new FakeRpc({ messages, selfAddr, group })
  const adapter = new DeltaChatAdapter({
    core,
    dataDir: path.join(home, 'adapters', 'delta-chat'),
    config: { pollIntervalMs: 20 },
    logger: quiet.logger,
    createRpc: () => rpc,
  })
  await core.attachAdapter(adapter)
  return { core, engine, adapter, rpc }
}

const incoming = (id = 101, text = 'hello') => ({
  id,
  text,
  timestamp: Math.floor(Date.now() / 1000),
  chatId: 42,
  fromId: 2,
  sender: { id: 2, address: 'friend@y', displayName: 'friend' },
  isInfo: false,
})

async function waitFor(check, { timeoutMs = 3000 } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('condition not met in time')
}

test('inbound Delta message reaches the core and the reply is sent', async () => {
  const { core, adapter, rpc } = await setup({ messages: [incoming()] })
  await adapter.start()
  await waitFor(() => rpc.sent.length > 0)
  assert.equal(rpc.sent[0].chatId, 42)
  assert.equal(rpc.sent[0].text, 'pong')

  const conv = core.conversation('delta-chat', '42')
  assert.equal(conv.history[0].text, 'hello')
  assert.equal(conv.personId, core.state.people[conv.personId].id)
  assert.match(rpc.calls.map((item) => item[0]).join(','), /markseen_msgs/)
  await adapter.stop()
  await core.stop()
})

test('Delta attachments clear dc.db-blobs after landing in the workspace', async () => {
  const fileMessage = { ...incoming(501, '看这个'), fileName: 'picture.bin' }
  const { core, adapter, rpc } = await setup({ messages: [fileMessage] })
  const blobDir = path.join(adapter.dataDir, 'rpc', 'b0eba31d-f0b8-4b82-be57-9d427aa57883', 'dc.db-blobs')
  fs.mkdirSync(blobDir, { recursive: true })
  const blob = path.join(blobDir, 'picture.bin')
  fs.writeFileSync(blob, 'picture')
  const originalCall = rpc.call.bind(rpc)
  rpc.call = async (method, params = []) => {
    if (method === 'download_full_message' && params[1] === 501) {
      rpc.calls.push([method, params])
      return null
    }
    if (method === 'get_message' && params[1] === 501) return { ...fileMessage, file: blob, fileName: 'picture.bin' }
    return originalCall(method, params)
  }
  await adapter.start()
  try {
    await waitFor(() => Boolean(core.conversation('delta-chat', '42')))
    const conv = core.conversation('delta-chat', '42')
    await waitFor(() => fs.existsSync(path.join(
      core.personDir(conv.personId), 'workspace', 'inbox', 'picture.bin',
    )))
    await waitFor(() => /picture\.bin/.test(conv.history.find((item) => item.role === 'friend')?.text || ''))
    assert.ok(rpc.calls.some(([method]) => method === 'download_full_message'), 'downloads the full message before reading its file')
    assert.equal(fs.existsSync(blob), false, 'the Delta download blob must be removed after copying')
    assert.equal(fs.existsSync(path.join(adapter.dataDir, 'inbox', '501-picture.bin')), false, 'the adapter inbox copy is removed after landing')
  } finally {
    await adapter.stop()
    await core.stop()
  }
})

test('group attachments also land in the sender workspace inbox', async () => {
  const fileMessage = { ...incoming(502, '看这个'), fileName: 'group.bin' }
  const { core, adapter, rpc } = await setup({ messages: [fileMessage], group: true })
  const blobDir = path.join(adapter.dataDir, 'rpc', 'b0eba31d-f0b8-4b82-be57-9d427aa57883', 'dc.db-blobs')
  fs.mkdirSync(blobDir, { recursive: true })
  const blob = path.join(blobDir, 'group.bin')
  fs.writeFileSync(blob, 'group-picture')
  const originalCall = rpc.call.bind(rpc)
  rpc.call = async (method, params = []) => {
    if (method === 'download_full_message' && params[1] === 502) return null
    if (method === 'get_message' && params[1] === 502) return { ...fileMessage, file: blob, fileName: 'group.bin' }
    return originalCall(method, params)
  }
  await adapter.start()
  try {
    await waitFor(() => core.conversation('delta-chat', '42')?.history?.some((item) => item.role === 'friend' && item.personId))
    const conv = core.conversation('delta-chat', '42')
    const entry = conv.history.find((item) => item.role === 'friend')
    assert.ok(entry?.personId)
    await waitFor(() => fs.existsSync(path.join(
      core.personDir(entry.personId), 'workspace', 'inbox', 'group.bin',
    )))
    assert.ok(fs.existsSync(path.join(
      core.personDir(conv.personId), 'workspace', 'inbox', 'group.bin',
    )), 'the group workspace keeps a readable copy for the group agent')
  } finally {
    await adapter.stop()
    await core.stop()
  }
})

test('recallMessages asks Delta to delete for everyone', async () => {
  const { core, adapter, rpc } = await setup({ messages: [] })
  await adapter.start()
  try {
    const result = await adapter.recallMessages({ chatId: 42 }, ['7', '8'])
    assert.equal(result.deleted, 2)
    const call = rpc.calls.find(([method]) => method === 'delete_messages_for_all')
    assert.deepEqual(call[1], [1, [7, 8]])
  } finally {
    await adapter.stop()
    await core.stop()
  }
})

test('own messages and info messages are ignored', async () => {
  const self = incoming(201, 'my own')
  self.sender = { id: 1, address: 'bot@x', displayName: 'me' }
  const info = { ...incoming(202), isInfo: true }
  const { core, adapter, rpc } = await setup({ messages: [self, info] })
  await adapter.start()
  await waitFor(() => rpc.polled)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(rpc.sent.length, 0)
  assert.equal(Object.keys(core.state.conversations).length, 0)
  await adapter.stop()
  await core.stop()
})

test('group chatter reaches the core with its sender and group identity', async () => {
  const { core, adapter, rpc } = await setup({
    messages: [incoming(301, 'just chatting')],
    group: true,
  })
  await adapter.start()
  await waitFor(() => core.conversation('delta-chat', '42')?.history?.some((item) => item.text === 'just chatting'))
  const conv = core.conversation('delta-chat', '42')
  const entry = conv.history.find((item) => item.text === 'just chatting')
  const group = core.person(conv.personId)
  assert.equal(conv.isGroup, true)
  assert.equal(group.kind, 'group')
  assert.equal(group.isOwner, false)
  assert.equal(entry.name, 'friend')
  assert.equal(core.person(entry.personId).name, 'friend')
  assert.ok(group.members.some((member) => member.personId === entry.personId))
  assert.ok(group.members.some((member) => member.name === 'other'))
  assert.equal(core.status().people, 2)
  assert.equal(core.status().groups, 1)
  await adapter.stop()
  await core.stop()
})

test('a group message addresses the bot by mentioning its name without @', async () => {
  const { core, adapter, rpc } = await setup({
    messages: [incoming(601, '随便聊聊'), incoming(602, '深酱在吗')],
    group: true,
    displayName: '深酱',
  })
  await waitFor(() => core.conversation('delta-chat', '42')?.history?.filter((item) => item.role === 'friend').length >= 2)
  const history = core.conversation('delta-chat', '42').history
  assert.equal(history.find((item) => item.text.includes('随便聊聊')).addressed, false)
  assert.equal(history.find((item) => item.text.includes('深酱在吗')).addressed, true)
  await waitFor(() => rpc.sent.length > 0)
  await adapter.stop()
  await core.stop()
})

test('adapter reports capabilities and account address after start', async () => {
  const { core, adapter } = await setup({ messages: [] })
  await adapter.start()
  assert.equal(adapter.addr, 'bot@x')
  assert.equal(adapter.capabilities.typing, true)
  const state = core.status()
  assert.equal(state.adapters.find((item) => item.id === 'delta-chat').state, 'up')
  await adapter.stop()
  await core.stop()
})

test('deleteUser removes the matching Delta contact and reports addresses that were not found', async () => {
  const { adapter, rpc } = await setup()
  await adapter.start()
  const result = await adapter.deleteUser({
    identities: [
      { adapterId: 'delta-chat', address: 'FRIEND@y' },
      { adapterId: 'delta-chat', address: 'nobody@y' },
    ],
  })
  assert.deepEqual(result, { deleted: 1, missing: 1 })
  assert.deepEqual(rpc.deletedContacts, [2])
  assert.ok(rpc.calls.some(([method, params]) => method === 'delete_contact' && params[0] === 1 && params[1] === 2))
  await adapter.stop()
})

test('a quote of the bot counts as addressing it, a quote of others is still kept as context', async () => {
  const toMe = { ...incoming(401, 'look at this'), quote: { text: 'earlier', messageId: 9, authorId: 1 } }
  const toOther = { ...incoming(402, 'haha'), quote: { text: 'elsewhere', messageId: 8, authorId: 3 } }
  const { core, adapter, rpc } = await setup({ messages: [toMe, toOther], group: true })
  await adapter.start()
  await waitFor(() => core.conversation('delta-chat', '42')?.history?.filter((item) => item.role === 'friend').length >= 2)
  const history = core.conversation('delta-chat', '42').history
  assert.equal(history.filter((item) => item.text.includes('look at this')).length, 1)
  assert.equal(history.filter((item) => item.text.includes('haha')).length, 1)
  const first = history.find((item) => item.text.includes('look at this'))
  const second = history.find((item) => item.text.includes('haha'))
  assert.equal(first.quote.text, 'earlier')
  assert.equal(second.quote.text, 'elsewhere')
  assert.equal(second.quote.author, 'other')
  await adapter.stop()
  await core.stop()
})

test('a sticker arrives as text instead of vanishing', async () => {
  const sticker = { ...incoming(501, ''), viewType: 'Sticker' }
  const { core, adapter } = await setup({ messages: [sticker] })
  await adapter.start()
  await waitFor(() => core.conversation('delta-chat', '42')?.history?.length > 0)
  const history = core.conversation('delta-chat', '42').history
  assert.match(history[0].text, /贴纸/)
  assert.equal(history[0].sticker, true)
  await adapter.stop()
  await core.stop()
})

test('a failed start clears running and reports the real reason so retry can work', async () => {
  const home = tempDir('ouk-delta-fail-')
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('delta-chat', true)
  const rpc = new FakeRpc({ messages: [], selfAddr: 'retry@x' })
  let missing = true
  const adapter = new DeltaChatAdapter({
    core,
    dataDir: path.join(home, 'adapters', 'delta-chat'),
    config: { pollIntervalMs: 20 },
    logger: quiet.logger,
    createRpc: () => {
      if (missing) throw new Error('找不到可在 android-arm64 上运行的 deltachat-rpc-server。请安装可选依赖 @deltachat/stdio-rpc-server-android-arm64')
      return rpc
    },
  })
  const failed = await core.attachAdapter(adapter)
  assert.equal(failed.state, 'down')
  assert.equal(adapter.running, false, 'a failed start must not stay marked running')
  assert.match(adapter.lastError, /deltachat-rpc-server/)
  assert.match(failed.error, /deltachat-rpc-server/)

  missing = false
  await core.retryAdapter('delta-chat')
  assert.equal(core.status().adapters.find((item) => item.id === 'delta-chat').state, 'up')
  assert.equal(adapter.running, true)
  assert.equal(adapter.lastError, '')
  await adapter.stop()
  await core.stop()
})

test('the Delta account name and avatar follow the kernel', async () => {
  const home = tempDir('ouk-delta-name-')
  process.env.DSH_HOME = home
  const core = new OukCore(quiet)
  await core.start()
  await core.setAdapterEnabled('delta-chat', true)
  await core.saveSettings({ displayName: '深酱' })
  const picture = path.join(home, 'pic.png')
  fs.writeFileSync(picture, 'png')
  await core.setAvatar(picture)
  const rpc = new FakeRpc({ messages: [], selfAddr: 'name@x' })
  const adapter = new DeltaChatAdapter({
    core,
    dataDir: path.join(home, 'adapters', 'delta-chat'),
    config: { pollIntervalMs: 20 },
    logger: quiet.logger,
    createRpc: () => rpc,
  })
  await core.attachAdapter(adapter)
  const startConfig = rpc.calls.find(([method]) => method === 'batch_set_config')
  assert.equal(startConfig[1][1].displayname, '深酱')
  const startAvatar = rpc.calls.find(([method, params]) => method === 'set_config' && params[1] === 'selfavatar')
  assert.ok(startAvatar, 'a restarted adapter picks up the kernel avatar')
  assert.equal(startAvatar[1][2], path.join(core.root, 'avatar.png'))
  rpc.calls.length = 0
  await core.saveSettings({ displayName: '后来改的' })
  const synced = rpc.calls.find(([method, params]) => method === 'set_config' && params[1] === 'displayname')
  assert.ok(synced, 'a live adapter gets the new display name')
  assert.equal(synced[1][2], '后来改的')
  const nextPicture = path.join(home, 'next.png')
  fs.writeFileSync(nextPicture, 'png2')
  await core.setAvatar(nextPicture)
  const avatar = rpc.calls.find(([method, params]) => method === 'set_config' && params[1] === 'selfavatar')
  assert.ok(avatar, 'a live adapter gets the new avatar')
  assert.equal(avatar[1][2], path.join(core.root, 'avatar.png'))
  await adapter.stop()
  await core.stop()
})
