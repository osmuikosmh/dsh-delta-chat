import assert from 'node:assert/strict'
import test from 'node:test'
import { tempDir } from './tmp.mjs'
import { presetDisplayName, presetPersonaPrompt } from '../lib/preset-prompt.js'
import { askUtility } from '../lib/model-call.js'

const { OukCore } = await import('../lib/core.js')

test('preset persona prefix is read from DSH preset YAML', () => {
  const yaml = `- id: persona
  name: '@deepseek-ai/dsh-persona'
  config:
    prefix: 该助手为DeepSeek，由深度求索公司创造。
    complete: true
- id: tool-web
  name: '@deepseek-ai/dsh-tool-web'
`
  assert.equal(presetPersonaPrompt(yaml), '该助手为DeepSeek，由深度求索公司创造。')
  assert.equal(presetPersonaPrompt(`- id: persona
  name: '@deepseek-ai/dsh-persona'
  config:
    prefix: |-
      第一行
      第二行: 有冒号
    complete: true
`), '第一行\n第二行: 有冒号')
  assert.equal(presetDisplayName('chat'), '聊天模式')
  assert.equal(presetDisplayName('minimal'), '极简模式')
  assert.equal(presetDisplayName('custom', '定制模式'), '定制模式')
})

test('core reads a preset persona prompt from the DSH registry and caches it', async () => {
  process.env.DSH_HOME = tempDir('ouk-preset-prompt-')
  let reads = 0
  const registry = {
    list: async () => [{ id: 'minimal' }],
    readDocument: async (id) => {
      reads += 1
      assert.equal(id, 'minimal')
      return { content: `- id: persona\n  name: '@deepseek-ai/dsh-persona'\n  config:\n    prefix: Minimal persona\n` }
    },
  }
  const ctx = { logger: { warn() {} }, get: (name) => name === 'agentPresets' ? registry : undefined }
  const core = new OukCore(ctx)
  await core.start()
  assert.equal(await core.agentPresetPrompt('minimal'), 'Minimal persona')
  assert.equal(await core.agentPresetPrompt('minimal'), 'Minimal persona')
  assert.equal(reads, 1)
  assert.equal(core.setting('prefilterPreset'), 'chat')
  assert.equal(core.setting('utilityPreset'), 'minimal')
  await core.stop()
})

test('utility calls prepend the selected preset persona to their system prompt', async () => {
  const seen = []
  const llm = {
    async resolveModelInfo() { return {} },
    stream(options) {
      seen.push(options)
      return (async function* () {
        yield { type: 'text-delta', text: 'ok' }
      })()
    },
  }
  const ctx = { get: (name) => name === 'llm' ? llm : undefined }
  const core = {
    setting: (key) => key === 'utilityPreset' ? 'minimal' : '',
    agentPresetPrompt: async (id) => id === 'minimal' ? 'Minimal persona' : '',
  }
  const text = await askUtility({
    ctx,
    core,
    system: 'Only return JSON.',
    prompt: 'judge this',
    selection: { provider: 'p', model: 'm' },
  })
  assert.equal(text, 'ok')
  assert.equal(seen[0].system, 'Minimal persona\n\nOnly return JSON.')
})
