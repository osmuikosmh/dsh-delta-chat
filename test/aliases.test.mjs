import assert from 'node:assert/strict'
import test from 'node:test'

const { legacyName, registerTool } = await import('../lib/aliases.js')

test('legacyName maps ouk_* back to delta_chat_*', () => {
  assert.equal(legacyName('ouk_note'), 'delta_chat_note')
  assert.equal(legacyName('ouk_schedule_cancel'), 'delta_chat_schedule_cancel')
  assert.equal(legacyName('something_else'), '')
})

test('registerTool registers both names unless legacy is off', () => {
  const tools = new Map()
  const ctx = { tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) } } }
  registerTool(ctx, { name: 'ouk_note', description: 'Record.', async execute() {} })
  assert.ok(tools.has('ouk_note'))
  assert.ok(tools.has('delta_chat_note'))
  assert.match(tools.get('delta_chat_note').description, /旧名/)

  const only = new Map()
  const ctx2 = { tools: { register: (def) => { only.set(def.name, def); return () => only.delete(def.name) } } }
  registerTool(ctx2, { name: 'ouk_note', description: 'x', async execute() {} }, { legacy: false })
  assert.deepEqual([...only.keys()], ['ouk_note'])
})
