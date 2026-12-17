import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { createTranslator } = await import('../lib/prompt-translate.js')

function fakeCtx(answer) {
  const calls = []
  const ctx = {
    calls,
    get: (name) => (name === 'llm'
      ? {
        stream(options) {
          calls.push(options)
          const text = typeof answer === 'function' ? answer(options) : answer
          return (async function* gen() {
            if (text instanceof Error) throw text
            yield { type: 'text-delta', text }
          })()
        },
      }
      : null),
  }
  return ctx
}

const ENGLISH = 'You are a chat bot with a short, playful voice. '.repeat(20)

test('fresh installs ship the persona and limits prompts', async () => {
  const home = tempDir('ouk-prompts-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  await core.stop()
  const persona = fs.readFileSync(path.join(home, 'ouk', 'prompts', 'persona.md'), 'utf8')
  const limits = fs.readFileSync(path.join(home, 'ouk', 'prompts', 'limits.md'), 'utf8')
  assert.match(persona, /身份/)
  assert.match(limits, /别主动跑题|乱动/)
})

test('translation caches English persona and limits and refreshes only when stale', async () => {
  const home = tempDir('ouk-translate-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  await core.writePrompt('persona', '# 人设\n你是深酱，说话很短，嘴硬心软。'.repeat(6))
  await core.writePrompt('limits', '- 别乱动文件\n- 说话尽量短')
  core.defaultSelection = () => ({ provider: 'p', model: 'm' })
  const ctx = fakeCtx(ENGLISH)
  const translator = createTranslator({ ctx, core, logger: { warn() {} } })
  assert.equal(translator.status().needsEnglish, true)
  assert.equal(translator.status().needsLimitsEnglish, true)

  assert.equal(await translator.translate({ force: false }), true)
  assert.ok(ctx.calls.length > 0)
  assert.equal(ctx.calls[0].purpose, 'ouk-translate')
  const english = fs.readFileSync(path.join(home, 'ouk', 'prompts', 'persona.en.md'), 'utf8')
  const limitsEnglish = fs.readFileSync(path.join(home, 'ouk', 'prompts', 'limits.en.md'), 'utf8')
  assert.match(english, /^<!-- source:/)
  assert.match(english, /short, playful voice/)
  assert.match(limitsEnglish, /^<!-- source:/)
  assert.equal(translator.status().needsEnglish, false)
  assert.equal(translator.status().needsLimitsEnglish, false)
  assert.equal(translator.status().translating, false)
  assert.equal(translator.status().error, null)
  assert.equal(core.enabled, true)
  assert.equal(core.prompts.style(), english.replace(/^<!--[^>]*-->\s*/, '').trim())

  const before = ctx.calls.length
  assert.equal(await translator.translate({ force: false }), false, 'fresh caches are not retranslated')
  assert.equal(ctx.calls.length, before)

  await core.writePrompt('persona', '# 人设\n换成另一个更长的中文人格描述，方便触发重新翻译。'.repeat(8))
  assert.equal(translator.status().needsEnglish, true)
  assert.equal(await translator.translate({ force: false }), true)
  assert.ok(ctx.calls.length > before)
  await core.stop()
})

test('a broken model records the translation error instead of throwing forever', async () => {
  const home = tempDir('ouk-translate-fail-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  await core.writePrompt('persona', '你是深酱。'.repeat(20))
  core.defaultSelection = () => ({ provider: 'p', model: 'm' })
  const translator = createTranslator({ ctx: fakeCtx(new Error('llm down')), core, logger: { warn() {} } })
  await assert.rejects(() => translator.translate({ force: true }))
  assert.equal(translator.status().translating, false)
  assert.match(String(translator.status().error), /llm down/)
  assert.equal(translator.status().needsEnglish, true)
  await core.stop()
})

test('translation uses the host default model and skips unsupported reasoning effort', async () => {
  const home = tempDir('ouk-translate-host-')
  process.env.DSH_HOME = home
  const calls = []
  const llm = {
    async resolveModelInfo(provider, model) {
      return { provider, id: model, name: model, reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } }
    },
    stream(options) {
      calls.push(options)
      if (options.reasoningEffort !== undefined) {
        throw new Error(`does not support reasoning effort "${options.reasoningEffort}"`)
      }
      return (async function* gen() {
        yield { type: 'text-delta', index: 0, text: ENGLISH }
      })()
    },
  }
  const hostDefault = { currentSelection: () => ({ provider: 'magpie', model: 'apikeyfan/gpt-6.3-astra' }) }
  const ctx = {
    logger: { warn() {} },
    agentDefaultModel: hostDefault,
    get: (name) => (name === 'llm' ? llm : name === 'agentDefaultModel' ? hostDefault : null),
  }
  const core = new OukCore(ctx, {})
  await core.start()
  await core.writePrompt('persona', '你是深酱。'.repeat(20))
  assert.equal(core.utilitySelection(), null)
  assert.equal(core.defaultSelection()?.provider, 'magpie')
  const translator = createTranslator({ ctx, core, logger: { warn() {} } })
  assert.equal(await translator.translate({ force: true }), true)
  assert.ok(calls.length > 0)
  assert.equal(calls[0].reasoningEffort, undefined)
  assert.equal(calls[0].provider, 'magpie')
  assert.equal(calls[0].model, 'apikeyfan/gpt-6.3-astra')
  assert.equal(translator.status().error, null)
  assert.equal(translator.status().needsEnglish, false)
  await core.stop()
})

test('translation falls back to the only advertised model when nothing is configured', async () => {
  const home = tempDir('ouk-translate-catalog-')
  process.env.DSH_HOME = home
  const calls = []
  const llm = {
    listProviders: () => [{ id: 'magpie', name: 'Magpie' }],
    async listModels(provider) {
      return [{ provider, id: 'apikeyfan/gpt-6.3-astra', name: 'Astra' }]
    },
    async resolveModelInfo(provider, model) {
      return { provider, id: model, name: model, reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }
    },
    stream(options) {
      calls.push(options)
      if (options.reasoningEffort !== undefined) throw new Error('unsupported reasoning effort')
      return (async function* gen() {
        yield { type: 'text-delta', index: 0, text: ENGLISH }
      })()
    },
  }
  const ctx = { logger: { warn() {} }, get: (name) => (name === 'llm' ? llm : null) }
  const core = new OukCore(ctx, {})
  await core.start()
  await core.writePrompt('persona', '你是深酱。'.repeat(20))
  assert.equal(core.defaultSelection(), null)
  const translator = createTranslator({ ctx, core, logger: { warn() {} } })
  assert.equal(await translator.translate({ force: true }), true)
  assert.equal(calls[0].provider, 'magpie')
  assert.equal(calls[0].model, 'apikeyfan/gpt-6.3-astra')
  assert.equal(calls[0].reasoningEffort, undefined)
  assert.equal(translator.status().error, null)
  await core.stop()
})

test('a stale pinned utility provider falls back to the host model', async () => {
  const home = tempDir('ouk-translate-stale-')
  process.env.DSH_HOME = home
  const calls = []
  const llm = {
    listProviders: () => [{ id: 'magpie', name: 'Magpie' }],
    async listModels() { return [{ provider: 'magpie', id: 'apikeyfan/gpt-6.3-astra', name: 'Astra' }] },
    async resolveModelInfo(provider, model) {
      return { provider, id: model, name: model, reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }
    },
    stream(options) {
      calls.push(options)
      if (options.reasoningEffort !== undefined) throw new Error('unsupported reasoning effort')
      return (async function* gen() {
        yield { type: 'text-delta', index: 0, text: ENGLISH }
      })()
    },
  }
  const hostDefault = { currentSelection: () => ({ provider: 'magpie', model: 'apikeyfan/gpt-6.3-astra' }) }
  const ctx = { logger: { warn() {} }, agentDefaultModel: hostDefault, get: (name) => (name === 'llm' ? llm : name === 'agentDefaultModel' ? hostDefault : null) }
  const core = new OukCore(ctx, {})
  await core.start()
  await core.saveSettings({ utilityProvider: 'deepseek-account', utilityModel: 'deepseek-flash' })
  await core.writePrompt('persona', '你是深酱。'.repeat(20))
  assert.equal(core.utilitySelection()?.provider, 'deepseek-account')
  const translator = createTranslator({ ctx, core, logger: { warn() {} } })
  assert.equal(await translator.translate({ force: true }), true)
  assert.equal(calls[0].provider, 'magpie')
  assert.equal(calls[0].model, 'apikeyfan/gpt-6.3-astra')
  assert.equal(translator.status().error, null)
  await core.stop()
})
