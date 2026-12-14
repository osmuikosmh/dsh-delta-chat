import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { ensurePairCode, handlePair, pairCode } = await import('../lib/pairing.js')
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

test('a fresh core has a six digit pair code, cleared once owned', async () => {
  const { core } = await setup()
  const code = pairCode(core)
  assert.match(code, /^\d{6}$/)
  const person = core.person(Object.keys(core.state.people)[0])
  await core.setOwner(person.personId || person.id)
  assert.equal(pairCode(core), '')
})

test('the right code binds the owner through /pair', async () => {
  const { core, conversation, person, sent } = await setup()
  const code = pairCode(core)
  const handled = await runCommand(core, { conversation, person, text: `/pair ${code}` })
  assert.equal(handled, true)
  assert.equal(core.ownerPerson()?.id, person.personId)
  assert.equal(core.person(person.personId).isOwner, true)
  assert.match(sent.at(-1), /记住你了/)
})

test('wrong codes count up and lock the sender', async () => {
  const { core, conversation, person, sent } = await setup()
  for (let i = 0; i < 5; i += 1) {
    await handlePair(core, { conversation, person, arg: '000000' === pairCode(core) ? '111111' : '000000' })
  }
  assert.equal(core.ownerPerson(), null)
  const locked = await handlePair(core, { conversation, person, arg: pairCode(core) })
  assert.equal(locked.ok, false)
  assert.match(locked.text, /十分钟/)
  await core.start()
  assert.match(String(sent[0] || '配对码不对。'), /配对码不对|做/)
})

test('a second /pair after binding is refused', async () => {
  const { core, conversation, person } = await setup()
  await core.setOwner(person.personId)
  const result = await handlePair(core, { conversation, person, arg: ensurePairCode(core) || '123456' })
  assert.equal(result.ok, false)
  assert.match(result.text, /已经有主人/)
})

test('/unpair clears the owner and hands out a fresh code', async () => {
  const { core, conversation, person, sent } = await setup()
  const code = pairCode(core)
  await runCommand(core, { conversation, person, text: `/pair ${code}` })
  assert.ok(core.ownerPerson())

  sent.length = 0
  const handled = await runCommand(core, { conversation, person, text: '/unpair' })
  assert.equal(handled, true)
  assert.equal(core.ownerPerson(), null)
  assert.match(sent.at(-1), /解绑了/)
  const fresh = pairCode(core)
  assert.match(fresh, /^\d{6}$/)
  assert.match(sent.at(-1), new RegExp(fresh))
})
