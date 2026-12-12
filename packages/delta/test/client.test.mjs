import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const file = path.join(import.meta.dirname, '..', 'lib', 'client.js')

function load(filePath) {
  const source = fs.readFileSync(filePath, 'utf8')
  let definition
  globalThis.window = { __ModuleLoader__: { load: (def) => { definition = def } } }
  new Function(source)() // eslint-disable-line no-new-func
  assert.ok(definition, 'bundle registers itself with __ModuleLoader__')
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (value) => [value, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    Fragment: 'fragment',
  }
  return { ...definition.factory((name) => react), bundleId: definition.id }
}

test('delta client registers its settings section and the core adapter tab', () => {
  const mod = load(file)
  assert.equal(mod.bundleId, 'dsh-ouk-delta-chat', 'bundle id must match the package name')
  assert.deepEqual(mod.inject, ['slots'])
  const sections = []
  const tabs = []
  let injections = 0
  const ctx = {
    slots: {
      inject: (name, run) => { injections += 1; assert.ok(['settings.section', 'ouk.settings.tab'].includes(name), name); run() },
      register: (declaration, Component) => {
        if (declaration.name === 'settings.section') sections.push({ id: declaration.id, label: declaration.label?.(), Component })
        else tabs.push({ slot: declaration.name, id: declaration.id, Component })
      },
    },
  }
  mod.apply(ctx)
  assert.equal(injections, 2, 'one inject for the section, one for the adapter tab')
  assert.equal(sections.length, 1)
  assert.equal(sections[0].id, 'ouk-delta-chat')
  assert.equal(sections[0].label, 'Delta Chat 适配器')
  assert.equal(tabs.length, 1)
  assert.equal(tabs[0].slot, 'ouk.settings.tab')
  assert.equal(tabs[0].id, 'delta-chat')
})
