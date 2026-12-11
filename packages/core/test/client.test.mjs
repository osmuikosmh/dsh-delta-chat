import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

const ROOT = path.resolve(import.meta.dirname, '..')

function loadBundle(file) {
  let captured = null
  const sandbox = { window: { __ModuleLoader__: { load: (m) => { captured = m } } }, console }
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file })
  assert.ok(captured, `${file} did not register with __ModuleLoader__`)
  const React = {
    createElement: (...args) => args,
    useState: () => [null, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: () => ({ current: null }),
  }
  const result = captured.factory((id) => {
    assert.equal(id, 'react')
    return React
  })
  assert.equal(typeof result.apply, 'function')
  assert.ok(Array.isArray(result.inject))
  return captured.id
}

test('core settings bundle loads and exports apply/inject', () => {
  assert.equal(loadBundle(path.join(ROOT, 'lib', 'client.js')), 'dsh-ouk-core')
})

test('delta settings bundle loads and exports apply/inject', () => {
  const delta = path.resolve(import.meta.dirname, '..', '..', 'delta', 'lib', 'client.js')
  assert.equal(loadBundle(delta), 'dsh-ouk-delta')
})
