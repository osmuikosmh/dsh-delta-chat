import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { parseCommand, helpText, runCommand } = await import('../lib/commands.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')

function coreWith(command) {
  const home = tempDir('ouk-cmd-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  const sent = []
  const adapter = {
    ...loopbackAdapter(),
    displayName: 'Loopback',
    commands: () => [command],
    async send(ref, { text }) { sent.push(text); return '1' },
  }
  return { core, adapter, sent }
}

test('one slash is the kernel, two slashes are the adapter', () => {
  assert.deepEqual(parseCommand('/relay add x.org'), { scope: 'kernel', name: 'relay', arg: 'add x.org' })
  assert.deepEqual(parseCommand('//relay add x.org'), { scope: 'adapter', name: 'relay', arg: 'add x.org' })
  assert.deepEqual(parseCommand('／帮助'), { scope: 'kernel', name: '帮助', arg: '' })
  assert.deepEqual(parseCommand('／／帮助'), { scope: 'adapter', name: '帮助', arg: '' })
  assert.equal(parseCommand('/'), null)
  assert.equal(parseCommand('hi /relay'), null)
})

test('known command runs for the owner and answers in one line', async () => {
  const { core, adapter, sent } = coreWith({
    name: 'relay', description: 'test', ownerOnly: true,
    async run({ arg }) { return `ok:${arg}` },
  })
  await core.start()
  await core.attachAdapter(adapter)
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '我' })
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'me@x', name: '我' })
  person.isOwner = true
  conversation.personId = person.id
  const handled = await runCommand(core, { conversation, person, text: '//relay add x.org' })
  assert.equal(handled, true)
  assert.deepEqual(sent, ['ok:add x.org'])
})

test('owner-only commands are refused for friends, and /help lists commands', async () => {
  const { core, adapter, sent } = coreWith({
    name: 'relay', description: '中转站', ownerOnly: true,
    async run() { return 'should not run' },
  })
  await core.start()
  await core.attachAdapter(adapter)
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '朋友' })
  const friend = core.resolvePerson({ adapterId: 'loopback', address: 'f@x', name: '朋友' })
  conversation.personId = friend.id
  assert.equal(await runCommand(core, { conversation, person: friend, text: '//relay list' }), true)
  assert.match(sent[0], /只有主人/)

  sent.length = 0
  assert.equal(await runCommand(core, { conversation, person: friend, text: '//help' }), true)
  assert.match(sent[0], /\/\/relay 中转站/)

  // The kernel namespace is closed: /relay is not a kernel command, so it gets
  // the kernel help instead of reaching a transport.
  sent.length = 0
  assert.equal(await runCommand(core, { conversation, person: friend, text: '/relay list' }), true)
  assert.match(sent[0], /没有 \/relay 这条命令/)
  // An unknown kernel command answers with the kernel help, not a model turn.
  sent.length = 0
  assert.equal(await runCommand(core, { conversation, person: friend, text: '/nosuch' }), true)
  assert.match(sent[0], /没有 \/nosuch 这条命令/)
  assert.match(sent[0], /\/pair/)
  assert.match(helpText(core), /\/help/)
  assert.doesNotMatch(helpText(core), /\/relay/)
})
