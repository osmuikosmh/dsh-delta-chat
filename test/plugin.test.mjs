import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const home = tempDir('ouk-plugin-')
process.env.DSH_HOME = home

const plugin = await import('../index.js')

test('the core plugin injects agentPresets so the preset roster is readable', () => {
  assert.ok(plugin.inject.includes('agentPresets'))
})

test('the core plugin registers its tools and provides oukCore', async () => {
  const tools = new Map()
  const provided = new Map()
  const effects = []
  const injected = []
  const registry = {
    list: async () => [
      { id: 'standard', name: 'Standard' },
      { id: 'broken', name: 'Broken', broken: 'missing plugin' },
    ],
  }
  const ctx = {
    logger: { warn() {}, info() {} },
    config: {},
    tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) } },
    provide: (name, value) => { provided.set(name, value); return () => provided.delete(name) },
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose) },
    inject: (deps, run) => {
      injected.push(deps)
      if (Array.isArray(deps) && deps.includes('agentPresets')) {
        run({ agentPresets: registry, get: (name) => name === 'agentPresets' ? registry : null })
      }
    },
    plugin: () => {},
    get: () => null,
  }
  plugin.apply(ctx, {})
  const core = provided.get('oukCore')
  assert.ok(core, 'oukCore provided')
  assert.ok(injected.some((deps) => deps.includes('agentPresets')))
  assert.equal(core.agentPresetService, registry)
  assert.deepEqual(await core.agentPresetChoices(), { available: true, options: [{ id: 'standard', name: 'Standard' }] })
  assert.ok(core.root.endsWith(path.join(home, 'ouk')) || core.root.endsWith(path.join('.dsh', 'ouk')), core.root)
  for (const name of ['ouk_status', 'ouk_migrate', 'ouk_note', 'ouk_recall', 'ouk_say', 'ouk_end_turn', 'ouk_schedule', 'ouk_schedules', 'ouk_schedule_cancel', 'ouk_wakeup', 'ouk_session_search', 'ouk_self', 'ouk_evolve', 'ouk_prompt', 'ouk_archive_sessions', 'ouk_workspaces', 'ouk_start', 'ouk_stop']) {
    assert.ok(tools.has(name), `tool ${name}`)
  }
  for (const dispose of effects.reverse()) await dispose()
})
