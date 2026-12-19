import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { composeSystemPrompt } = await import('../lib/persona.js')

function context() {
  const tools = new Map()
  return {
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    devices: tools,
  }
}

test('an adapter\'s tools are mounted, owner-gated and unmounted on detach', async () => {
  const home = tempDir('ouk-adaptools-')
  process.env.DSH_HOME = home
  const ctx = context()
  const core = new OukCore({ ...ctx, logger: { warn() {} } })
  await core.start()
  await core.attachAdapter({
    id: 'fake',
    displayName: 'Fake Chat',
    capabilities: { contacts: true },
    tools: () => [{
      name: 'ouk_fake_contacts',
      description: 'x',
      access: 'owner',
      async execute() { return { ok: true, text: 'owner only' } },
    }],
  })
  const tool = ctx.devices.get('ouk_fake_contacts')
  assert.ok(tool, 'tool registered')
  const denied = await tool.execute({}, {})
  assert.equal(denied.ok, false)
  // An owner session resolves through conversation.agentSessionId.
  const person = core.resolvePerson({ adapterId: 'fake', address: 'o@x', name: 'Owner' })
  core.state.people[person.personId].isOwner = true
  const conversation = core.ensureConversation({ adapterId: 'fake', chatId: 'chat-1', personId: person.personId })
  conversation.agentSessionId = 'session-owner'
  const allowed = await tool.execute({ agent: { session: { id: 'session-owner' } } }, {})
  assert.deepEqual(allowed, { ok: true, text: 'owner only' })
  await core.detachAdapter('fake')
  assert.equal(ctx.devices.has('ouk_fake_contacts'), false)
  await core.stop()
})

test('a duplicate tool name from an adapter is audited without aborting startup', async () => {
  const home = tempDir('ouk-adaptools-dup-')
  process.env.DSH_HOME = home
  const tools = new Map()
  const ctx = {
    tools: {
      register(def) {
        if (def.name === 'ouk_taken') throw new Error('duplicate tool')
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
  }
  const core = new OukCore({ ...ctx, logger: { warn() {} } })
  await core.start()
  await core.attachAdapter({
    id: 'fake',
    tools: () => [
      { name: 'ouk_taken', description: 'x', async execute() { return { ok: true, text: '' } } },
      { name: 'ouk_fake_ok', description: 'x', async execute() { return { ok: true, text: '' } } },
    ],
  })
  assert.equal(core.adapters.get('fake')?.state, 'up')
  assert.ok(tools.get('ouk_fake_ok'))
  assert.match(fs.readFileSync(core.auditFile, 'utf8'), /"event":"adapter.tool_failed".*"tool":"ouk_taken"/)
  await core.stop()
})

test('the core prompt names the transport the adapter gives it', () => {
  const own = composeSystemPrompt('风格', '', '', '鱼', { label: 'Fake Chat', notes: '- 只在这里出现的说明' })
  assert.match(own, /You are on Fake Chat/)
  assert.match(own, /只在这里出现的说明/)
  assert.doesNotMatch(own, /Delta Chat/)
})
