import assert from 'node:assert/strict'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { issuePairCode, handlePair, pairCode, pairCodeExpiresAt } = await import('../lib/pairing.js')
const { runCommand } = await import('../lib/commands.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')

async function setup() {
  const home = tempDir('ouk-pair-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  const sent = []
  core.outbound = { async sayText(_c, text) { sent.push(text) } }
  await core.start()
  await core.attachAdapter({ ...loopbackAdapter(), displayName: 'Loopback' })
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '访客' })
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'guest@x', name: '访客' })
  conversation.personId = person.personId
  return { core, conversation, person, sent }
}

test('no pair code exists until /pair asks for one', async () => {
  const { core, conversation, person, sent } = await setup()
  assert.equal(pairCode(core), '')
  assert.equal(pairCodeExpiresAt(core), 0)
  await runCommand(core, { conversation, person, text: '/pair' })
  const code = pairCode(core)
  assert.match(code, /^\d{6}$/)
  assert.ok(pairCodeExpiresAt(core) > Date.now())
  assert.ok(pairCodeExpiresAt(core) <= Date.now() + 60_000)
  assert.match(sent.at(-1), /设置页/)
  assert.ok(!sent.at(-1).includes(code), 'the code stays out of the chat')
})

test('a second /pair keeps an unexpired code, an expired one is replaced', async () => {
  const { core, conversation, person } = await setup()
  await issuePairCode(core)
  const first = pairCode(core)
  const firstExpiry = pairCodeExpiresAt(core)
  await runCommand(core, { conversation, person, text: '/pair' })
  assert.equal(pairCode(core), first, 'still valid: the same code comes back')
  assert.equal(pairCodeExpiresAt(core), firstExpiry)

  core.state.pairCodeExpiresAt = Date.now() - 1
  assert.equal(pairCode(core), '')
  await issuePairCode(core)
  assert.match(pairCode(core), /^\d{6}$/)
  assert.ok(pairCodeExpiresAt(core) > Date.now() + 55_000)
})

test('the right code binds the owner through /pair', async () => {
  const { core, conversation, person, sent } = await setup()
  await issuePairCode(core)
  const code = pairCode(core)
  const handled = await runCommand(core, { conversation, person, text: `/pair ${code}` })
  assert.equal(handled, true)
  assert.equal(core.ownerPerson()?.id, person.personId)
  assert.equal(core.person(person.personId).isOwner, true)
  assert.equal(pairCode(core), '')
  assert.equal(pairCodeExpiresAt(core), 0)
  assert.match(sent.at(-1), /记住你了/)
})

test('an expired code cannot bind', async () => {
  const { core, conversation, person } = await setup()
  await issuePairCode(core)
  const code = pairCode(core)
  core.state.pairCodeExpiresAt = Date.now() - 1
  const result = await handlePair(core, { conversation, person, arg: code })
  assert.equal(result.ok, false)
  assert.match(result.text, /过期|不存在/)
  assert.equal(core.ownerPerson(), null)
})

test('wrong codes count up and lock the sender', async () => {
  const { core, conversation, person } = await setup()
  await issuePairCode(core)
  const code = pairCode(core)
  const wrong = code === '000000' ? '111111' : '000000'
  for (let i = 0; i < 5; i += 1) await handlePair(core, { conversation, person, arg: wrong })
  assert.equal(core.ownerPerson(), null)
  const locked = await handlePair(core, { conversation, person, arg: code })
  assert.equal(locked.ok, false)
  assert.match(locked.text, /十分钟/)
})

test('a second /pair after binding is refused', async () => {
  const { core, conversation, person } = await setup()
  await core.setOwner(person.personId)
  const result = await handlePair(core, { conversation, person, arg: '123456' })
  assert.equal(result.ok, false)
  assert.match(result.text, /已经有主人/)
})

test('/unpair clears the owner and does not mint a new code', async () => {
  const { core, conversation, person, sent } = await setup()
  await issuePairCode(core)
  await runCommand(core, { conversation, person, text: `/pair ${pairCode(core)}` })
  assert.ok(core.ownerPerson())

  sent.length = 0
  const handled = await runCommand(core, { conversation, person, text: '/unpair' })
  assert.equal(handled, true)
  assert.equal(core.ownerPerson(), null)
  assert.match(sent.at(-1), /解绑了/)
  assert.equal(pairCode(core), '', 'no new code until /pair is sent again')
  await runCommand(core, { conversation, person, text: '/pair' })
  assert.match(pairCode(core), /^\d{6}$/)
})
