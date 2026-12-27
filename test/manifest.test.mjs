import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'dsh-plugin.json'), 'utf8'))
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

test('package-root dsh-plugin.json satisfies the TUI admission shape', () => {
  assert.equal(manifest.$schema.startsWith('urn:') || /^https?:\/\//.test(manifest.$schema), true)
  assert.equal(manifest.manifestVersion, '0.15')
  assert.equal(manifest.id, pkg.name)
  assert.equal(manifest.name, pkg.name)
  assert.equal(manifest.version, pkg.version)
  assert.equal(manifest.facets.host.entry, './index.js')
  assert.equal(manifest.facets.host.apiVersion, 'v1alpha1')
  assert.deepEqual(manifest.requires, { contracts: [] })
  assert.deepEqual(manifest.permissions, [])
  assert.deepEqual(manifest.contributes, { commands: [] })
  assert.deepEqual(manifest.subscriptions, [])
})

test('dsh-plugin.json is included in the published package files', () => {
  assert.equal(pkg.files.includes('dsh-plugin.json'), true)
})
