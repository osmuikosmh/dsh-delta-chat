import assert from 'node:assert/strict'
import test from 'node:test'

const { registerTui, tuiCategories, tuiItems, TUI_COMMAND, TUI_SCENE_ID } = await import('../lib/tui.js')

test('tui categories expose adapters, core groups and advanced model settings', () => {
  const categories = tuiCategories()
  assert.deepEqual(categories.map((item) => item.id), ['adapters', 'basic', 'memory', 'evolve', 'agent', 'retry', 'model'])
  assert.ok(categories.some((item) => item.id === 'model'))
})

test('tui setting items mirror core settings without internal keys', () => {
  const values = { displayName: '测试', replyDebounceMs: 1200, chatProvider: 'deepseek', chatModel: 'chat' }
  const core = { setting: (key) => values[key] }
  const basic = tuiItems(core, 'basic')
  assert.ok(basic.some((item) => item.key === 'displayName' && item.value === '测试'))
  assert.ok(basic.some((item) => item.key === 'replyDebounceMs' && item.value === 1200))
  assert.equal(basic.some((item) => item.key === 'enabled'), false)
  const model = tuiItems(core, 'model')
  assert.ok(model.some((item) => item.key === 'chatProvider' && item.value === 'deepseek'))
  assert.equal(model.some((item) => item.key === 'avatarHash'), false)
  assert.equal(tuiItems(core, 'adapters').length, 0)
})

test('tui adapter items include live adapters and registered factories', () => {
  const adapter = {
    id: 'delta-chat',
    state: 'running',
    adapter: {},
  }
  const core = {
    adapters: new Map([['delta-chat', adapter]]),
    adapterFactories: new Map([['delta-chat', () => {}], ['dsh-im', () => {}]]),
    isAdapterEnabled: (id) => id === 'delta-chat',
  }
  const items = tuiItems(core, 'adapters')
  assert.equal(items.length, 2)
  assert.deepEqual(items.map((item) => [item.id, item.enabled, item.state]), [
    ['delta-chat', true, 'running'],
    ['dsh-im', false, 'registered'],
  ])
})

test('registerTui registers a scene and opens it from /ouk', () => {
  let scene
  let command
  let disposed
  let open = false
  const tuiCtx = {
    tuiScenes: {
      register(descriptor) {
        scene = descriptor
        return () => { disposed = 'scene' }
      },
      open(id) { return open && id === TUI_SCENE_ID },
    },
    commands: {
      register(definition) {
        command = definition
        return () => { disposed = 'command' }
      },
    },
    effect(fn) { this.dispose = fn() },
  }
  assert.equal(registerTui(tuiCtx, {}), true)
  assert.equal(scene.id, TUI_SCENE_ID)
  assert.equal(typeof scene.component, 'function')
  assert.equal(command.name, TUI_COMMAND)
  assert.equal(command.handler().kind, 'error')
  open = true
  assert.equal(command.handler().kind, 'success')
  tuiCtx.dispose()
  assert.ok(disposed)
})

test('the TUI plugin is a bundle row that waits for TUI services', async () => {
  const plugin = await import('../packages/tui/index.js')
  assert.equal(plugin.name, 'dsh-ouk-tui')
  assert.deepEqual(plugin.inject, ['oukCore', 'tuiScenes', 'commands'])
})

test('tui scene renders without host React and exposes adapter rows', () => {
  const core = {
    enabled: true,
    adapters: new Map([['delta-chat', { state: 'running', error: '' }]]),
    adapterFactories: new Map([['delta-chat', () => {}], ['dsh-im', () => {}]]),
    isAdapterEnabled: (id) => id === 'delta-chat',
    setting: (key) => ({ displayName: '测试' }[key]),
    status: () => ({ people: 1, groups: 0, conversations: 2 }),
    onChange: () => () => {},
  }
  let scene
  let command
  const tuiCtx = {
    tuiScenes: { register(descriptor) { scene = descriptor; return () => {} }, open() { return true } },
    commands: { register(definition) { command = definition; return () => {} } },
    effect() {},
  }
  registerTui(tuiCtx, core)
  assert.equal(command.name, 'ouk')
  let input
  let hook = 0
  const states = []
  const effects = []
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const index = hook++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value }]
    },
    useEffect(fn) { effects.push(fn) },
  }
  const ui = {
    Box: 'Box',
    Text: 'Text',
    useTerminalSize: () => ({ columns: 100, rows: 30 }),
    useInput(handler) { input = handler },
  }
  const tree = scene.component({ React, ui, close() {} })
  for (const fn of effects) fn()
  const text = []
  const walk = (node) => {
    if (node == null) return
    if (typeof node === 'string' || typeof node === 'number') { text.push(String(node)); return }
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (node.children) node.children.forEach(walk)
  }
  walk(tree)
  const rendered = text.join('\n')
  assert.match(rendered, /Ouk 内核设置/)
  assert.match(rendered, /delta-chat/)
  assert.match(rendered, /dsh-im/)
  assert.equal(typeof input, 'function')
})
