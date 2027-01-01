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

const PREFIXES = { kernel: ['/', '／'], adapter: ['//', '／／'] }

test('the adapter declares which prefix belongs to the kernel and which to its own commands', () => {
  assert.deepEqual(parseCommand('/relay add x.org', PREFIXES), { scope: 'kernel', prefix: '/', name: 'relay', arg: 'add x.org' })
  assert.deepEqual(parseCommand('//relay add x.org', PREFIXES), { scope: 'adapter', prefix: '//', name: 'relay', arg: 'add x.org' })
  assert.deepEqual(parseCommand('／帮助', PREFIXES), { scope: 'kernel', prefix: '／', name: '帮助', arg: '' })
  assert.deepEqual(parseCommand('／／帮助', PREFIXES), { scope: 'adapter', prefix: '／／', name: '帮助', arg: '' })
  assert.equal(parseCommand('/', PREFIXES), null)
  assert.equal(parseCommand('hi /relay', PREFIXES), null)

  const bang = { kernel: '!', adapter: '!!' }
  assert.deepEqual(parseCommand('!help me', bang), { scope: 'kernel', prefix: '!', name: 'help', arg: 'me' })
  assert.deepEqual(parseCommand('!!relay x', bang), { scope: 'adapter', prefix: '!!', name: 'relay', arg: 'x' })
  assert.equal(parseCommand('/help', bang), null, 'nothing is a command unless this adapter says its prefix is')
  assert.equal(parseCommand('//help', bang), null)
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
  assert.match(helpText(core, 'loopback'), /\/help/)
  assert.doesNotMatch(helpText(core, 'loopback'), /\/relay/)
})

test('runCommand takes prefixes from the adapter, not from the kernel', async () => {
  const { core, adapter, sent } = coreWith({
    name: 'relay', description: '中转站', ownerOnly: true,
    async run({ arg }) { return `ok:${arg}` },
  })
  adapter.commandPrefixes = () => ({ kernel: '!', adapter: '!!' })
  await core.start()
  await core.attachAdapter(adapter)
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '我' })
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'me@x', name: '我' })
  person.isOwner = true
  conversation.personId = person.id

  assert.equal(await runCommand(core, { conversation, person, text: '/help' }), null, 'old slash prefix is no longer special')
  assert.equal(sent.length, 0)

  await runCommand(core, { conversation, person, text: '!nosuch' })
  assert.match(sent.at(-1), /没有 !nosuch 这条命令/)
  assert.match(sent.at(-1), /!pair/)

  sent.length = 0
  await runCommand(core, { conversation, person, text: '!!help' })
  assert.match(sent[0], /!!relay 中转站/)

  sent.length = 0
  await runCommand(core, { conversation, person, text: '!!relay add x.org' })
  assert.deepEqual(sent, ['ok:add x.org'])
})

test('an adapter without commandPrefixes gets no command namespace', async () => {
  const { core, adapter, sent } = coreWith({
    name: 'relay', description: '中转站', ownerOnly: false,
    async run() { return 'should not run' },
  })
  delete adapter.commandPrefixes
  await core.start()
  await core.attachAdapter(adapter)
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '朋友' })
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'f@x', name: '朋友' })
  conversation.personId = person.id
  assert.equal(await runCommand(core, { conversation, person, text: '/help' }), null)
  assert.equal(sent.length, 0)
})

test('/clearcache previews, confirms and cancels through the core cleaner', async () => {
  const { core, adapter, sent } = coreWith({ name: 'noop', description: 'noop', async run() { return 'no' } })
  const calls = []
  core.clearCache = async (options) => {
    calls.push(options)
    return { ok: true, summary: `结果:${options.confirm ? 'confirm' : options.cancel ? 'cancel' : 'preview'}` }
  }
  await core.start()
  await core.attachAdapter(adapter)
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '我' })
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'me@x', name: '我' })
  person.isOwner = true
  conversation.personId = person.personId
  assert.equal(await runCommand(core, { conversation, person, text: '/clearcache' }), true)
  assert.equal(await runCommand(core, { conversation, person, text: '/clearcache confirm' }), true)
  assert.equal(await runCommand(core, { conversation, person, text: '/clearcache cancel' }), true)
  assert.deepEqual(sent, ['结果:preview', '结果:confirm', '结果:cancel'])
  assert.equal(calls[0].personId, person.personId)
  assert.equal(calls[0].conversation, conversation)
  assert.equal(calls[0].confirm, undefined)
  assert.equal(calls[1].confirm, true)
  assert.equal(calls[2].cancel, true)
  sent.length = 0
  assert.equal(await runCommand(core, { conversation, person, text: '/clearcache maybe' }), true)
  assert.match(sent[0], /用法/)
  assert.equal(calls.length, 3)
  assert.match(helpText(core, 'loopback'), /\/clearcache/)
  await core.stop()
})
