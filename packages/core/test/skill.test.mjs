import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const { oukSkillProvider, registerOukSkill } = await import('../lib/skill.js')

test('the adapter-development skill ships with the kernel package', async () => {
  const provider = oukSkillProvider()
  assert.equal(provider.name, 'dsh-ouk-core')
  const [candidate] = await provider.list({})
  assert.equal(candidate.name, 'ouk-adapter-dev')
  assert.match(candidate.description, /adapter/i)
  assert.equal(candidate.resourceBase.kind, 'directory')
  assert.ok(fs.existsSync(path.join(candidate.resourceBase.path, 'SKILL.md')), 'skill body is packaged')

  const loaded = await provider.get(candidate)
  assert.equal(loaded.name, 'ouk-adapter-dev')
  assert.match(loaded.content, /# Ouk kernel & adapter development/)
  assert.match(loaded.content, /capabilities/)
})

test('registration is provider-scoped so uninstalling removes the skill', () => {
  let captured = null
  let disposed = false
  const scope = {
    skills: {
      registerProvider(create) {
        captured = create({})
        return () => { disposed = true; captured = null }
      },
    },
  }
  const dispose = registerOukSkill(scope)
  assert.equal(captured.name, 'dsh-ouk-core')
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.equal(captured, null)
  assert.equal(disposed, true)
})

test('no skills service means no crash', () => {
  assert.equal(registerOukSkill({}), null)
})
