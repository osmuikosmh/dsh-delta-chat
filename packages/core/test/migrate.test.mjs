import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const { migrateLegacy, transformLegacyState } = await import('../lib/migrate.js')
const { OukCore } = await import('../lib/core.js')

function legacyTree() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ouk-migrate-'))
  const root = path.join(home, 'delta-chat')
  fs.mkdirSync(path.join(root, 'users', 'boss@x', 'inbox'), { recursive: true })
  fs.mkdirSync(path.join(root, 'users', 'boss@x', 'memory'), { recursive: true })
  fs.writeFileSync(path.join(root, 'users', 'boss@x', 'inbox', 'note.txt'), 'hello')
  fs.writeFileSync(path.join(root, 'users', 'boss@x', 'memory', 'page.md'), 'owner only')
  fs.mkdirSync(path.join(root, 'users', 'friend@y'), { recursive: true })
  fs.mkdirSync(path.join(root, 'prompts'), { recursive: true })
  fs.writeFileSync(path.join(root, 'prompts', 'persona.md'), '# persona')
  fs.writeFileSync(path.join(root, 'audit.jsonl'), '{"event":"old"}\n')
  const state = {
    version: 1,
    createdAt: 1000,
    displayName: '深酱',
    stats: { replies: 5 },
    ownerAddrs: ['boss@x', 'boss2@x'],
    ownerChatIds: [14],
    ownerFingerprint: 'AB CD EF',
    chats: {
      14: { chatId: 14, name: 'boss', addr: 'boss2@x', workspaceAddr: 'boss@x', owner: true, history: [{ role: 'friend', text: 'hi' }], mem: { short: 'x' }, mood: 'calm' },
      17: { chatId: 17, name: 'friend', addr: 'friend@y', workspaceAddr: 'friend@y', isGroup: false, history: [], memory: 'likes tea' },
    },
  }
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify(state))
  return home
}

test('transform folds owner aliases into one person', () => {
  const legacy = {
    ownerAddrs: ['boss@x', 'boss2@x'],
    ownerChatIds: [14],
    ownerFingerprints: ['ABCD'],
    chats: {
      14: { name: 'boss', addr: 'boss2@x', workspaceAddr: 'boss@x', owner: true },
      17: { name: 'friend', addr: 'friend@y', workspaceAddr: 'friend@y' },
    },
  }
  const state = transformLegacyState(legacy)
  const people = Object.values(state.people)
  assert.equal(people.length, 2)
  const owner = people.find((p) => p.isOwner)
  assert.equal(owner.identities.length, 2)
  assert.deepEqual(owner.fingerprints, ['ABCD'])
  assert.equal(Object.keys(state.conversations).length, 2)
  assert.equal(state.conversations['delta-chat:14'].owner, true)
  assert.equal(state.conversations['delta-chat:17'].owner, undefined)
})

test('migrate dry-run plans without writing, real run copies everything', async () => {
  const home = legacyTree()
  const dry = await migrateLegacy({ home, dryRun: true })
  assert.equal(dry.migrated, true)
  assert.equal(dry.people, 2)
  assert.equal(dry.conversations, 2)
  assert.equal(fs.existsSync(path.join(home, 'ouk', 'state.json')), false)

  const real = await migrateLegacy({ home })
  assert.equal(real.migrated, true)
  const state = JSON.parse(fs.readFileSync(path.join(home, 'ouk', 'state.json'), 'utf8'))
  assert.equal(Object.keys(state.people).length, 2)
  const owner = Object.values(state.people).find((p) => p.isOwner)
  assert.equal(state.conversations['delta-chat:14'].personId, owner.id)
  assert.equal(fs.readFileSync(path.join(home, 'ouk', 'prompts', 'persona.md'), 'utf8'), '# persona')
  assert.ok(fs.existsSync(path.join(home, 'ouk', 'people', owner.id, 'workspace', 'inbox', 'note.txt')))
  assert.ok(fs.existsSync(path.join(home, 'ouk', 'people', owner.id, 'memory', 'page.md')))
  assert.equal(fs.readFileSync(path.join(home, 'ouk', 'audit.jsonl'), 'utf8'), '{"event":"old"}\n')
  // Source untouched.
  assert.ok(fs.existsSync(path.join(home, 'delta-chat', 'state.json')))

  const again = await migrateLegacy({ home })
  assert.equal(again.migrated, false)
  assert.equal(again.reason, 'target-exists')
})

test('core.start migrates on first run and keeps people/conversations', async () => {
  const home = legacyTree()
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  assert.equal(Object.keys(core.state.people).length, 2)
  assert.equal(Object.keys(core.state.conversations).length, 2)
  assert.ok(core.state.people[Object.keys(core.state.people)[0]])
  await core.stop()

  const audit = fs.readFileSync(path.join(home, 'ouk', 'audit.jsonl'), 'utf8')
  assert.match(audit, /core\.migrate/)
})

test('messages land in one conversation per chat and carry the person', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ouk-conv-'))
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const event = (id) => ({
    adapterId: 'echo',
    chat: { id: 'c9', name: 'Chat' },
    sender: { id: 'u1', address: 'a@b', name: 'A' },
    message: { id, text: 'x', at: Date.now() },
  })
  const first = core.receiveMessage(event('m1'))
  const second = core.receiveMessage(event('m2'))
  assert.equal(first.conversationKey, second.conversationKey)
  assert.equal(Object.keys(core.state.conversations).length, 1)
  assert.ok(core.state.people[first.personId])
  await core.stop()
})
