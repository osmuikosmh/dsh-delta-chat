import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { tempDir } from './tmp.mjs'

const { OukCore } = await import('../lib/core.js')
const { registerCoreApi } = await import('../lib/api.js')
const { loopbackAdapter } = await import('./adapters/loopback.mjs')

function fakeWebServer() {
  const routes = new Map()
  return {
    register(def) {
      routes.set(def.path, def.handler)
      return () => routes.delete(def.path)
    },
    handler: (p) => routes.get(p),
  }
}

function request(handler, { method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const listeners = {}
    const req = {
      method,
      url: '/dsh-ouk/api',
      headers: { 'sec-fetch-site': 'same-origin' },
      on(event, cb) { listeners[event] = cb; return req },
      destroy() {},
    }
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k] = v },
      end(text) { resolve({ code: this.statusCode, body: JSON.parse(text) }) },
    }
    const run = async () => {
      const pending = handler(req, res)
      if (body !== null) {
        setTimeout(() => {
          listeners.data?.(Buffer.from(JSON.stringify(body)))
          listeners.end?.()
        }, 0)
      }
      await pending.catch(reject)
    }
    run()
  })
}

test('the settings API reports state and saves prompts', async () => {
  const home = tempDir('ouk-api-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  assert.ok(web.handler('/dsh-ouk/api'))
  await core.attachAdapter(loopbackAdapter())

  const first = await request(web.handler('/dsh-ouk/api'))
  assert.equal(first.code, 200)
  assert.equal(first.body.ok, true)
  assert.equal(first.body.running, true)
  assert.equal(first.body.adapters[0].id, 'loopback')
  assert.equal(first.body.adapters[0].state, 'up')
  assert.ok(fs.existsSync(first.body.paths.persona))

  const saved = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'savePersona', text: '# 新的人格\n' } })
  assert.equal(saved.code, 200)
  assert.equal(saved.body.ok, true)
  assert.equal(fs.readFileSync(path.join(home, 'ouk', 'prompts', 'persona.md'), 'utf8'), '# 新的人格\n')
  assert.equal(saved.body.state.prompts.persona, '# 新的人格\n')

  const conf = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'saveConfig', values: { wakeEveryMinutes: 5, bogus: 1 } } })
  assert.equal(conf.code, 200)
  assert.equal(conf.body.values.wakeEveryMinutes, 5)
  assert.equal(conf.body.values.bogus, undefined, 'unknown keys are dropped')
  assert.equal(first.body.settings.find((f) => f.key === 'wakeEveryMinutes').kind, 'number')

  const off = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'setAdapterEnabled', id: 'loopback', enabled: false } })
  assert.equal(off.code, 200, JSON.stringify(off.body))
  assert.equal(off.body.state.adapters[0].enabled, false, 'the switch needs the flag it is drawn from')
  const on = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'setAdapterEnabled', id: 'loopback', enabled: true } })
  assert.equal(on.body.state.adapters[0].enabled, true)

  const judge = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'setUtility', selection: { provider: 'p', model: 'm', reasoningEffort: 'high' } } })
  assert.equal(judge.code, 200)
  assert.deepEqual(judge.body.state.defaults.utility, { provider: 'p', model: 'm', reasoningEffort: 'high' })
  assert.equal(judge.body.state.settings.find((f) => f.key === 'utilityModel').hidden, true)

  const bad = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'nope' } })
  assert.equal(bad.code, 400)
  await core.stop()
})

test('memory is read on demand, transcript edits still work', async () => {
  const home = tempDir('ouk-api-mem-')
  process.env.DSH_HOME = home
  const { appendHistory } = await import('../lib/history.js')
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  await core.attachAdapter(loopbackAdapter())
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '小明' })
  appendHistory(conversation, { role: 'friend', text: '我叫小明', ts: 1 })
  conversation.memory = '小明，喜欢猫'
  conversation.personId = core.resolvePerson({ adapterId: 'loopback', address: 'a@b', name: '小明' }).personId
  core.person(conversation.personId).longMemory = '怕冷'

  const state = await request(web.handler('/dsh-ouk/api'))
  const card = state.body.conversations.find((item) => item.key === 'loopback:c1')
  assert.equal(card.memory, undefined, 'memory is not part of the status payload')
  assert.equal(card.transcript, undefined)
  assert.equal(card.memoryChars, undefined)

  const memory = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'readMemory', personId: conversation.personId } })
  assert.equal(memory.code, 200)
  assert.equal(memory.body.longMemory, '怕冷')

  const saved = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST',
    body: { action: 'saveMemory', key: 'loopback:c1', memory: '小明，怕冷', transcript: '对方: 你好\n我: 你好呀\n对方: 我叫小明' },
  })
  assert.equal(saved.code, 200)
  const history = core.conversation('loopback', 'c1').history
  assert.deepEqual(history.map((item) => item.role), ['friend', 'me', 'friend'])
  assert.equal(history[1].text, '你好呀')
})

test('the change stream pushes adapter state changes', async () => {
  const home = tempDir('ouk-api-sse-')
  process.env.DSH_HOME = home
  const { loopbackAdapter } = await import('./adapters/loopback.mjs')
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  await core.attachAdapter(loopbackAdapter())
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  const chunks = []
  const listeners = {}
  const res = {
    writeHead(code, headers) { this.statusCode = code; this.headers = headers },
    write(chunk) { chunks.push(String(chunk)) },
    end() {},
    on(name, fn) { listeners[name] = fn },
  }
  const req = { url: '/dsh-ouk/api?stream=1', headers: {}, on() {} }
  try {
    await web.handler('/dsh-ouk/api')(req, res)
    assert.equal(res.statusCode, 200)
    assert.match(res.headers['Content-Type'], /text\/event-stream/)
    core.markAdapterDown('loopback', 'rpc exited')
    assert.ok(chunks.some((chunk) => chunk.includes('"state":"down"')), 'pushed a change event')
  } finally {
    listeners.close?.()
    await core.stop()
  }
})

test('the API can flip the master switch and reports it', async () => {
  const home = tempDir('ouk-api-switch-')
  process.env.DSH_HOME = home
  const { loopbackAdapter } = await import('./adapters/loopback.mjs')
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  await core.attachAdapter(loopbackAdapter())
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })

  const off = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'setEnabled', enabled: false } })
  assert.equal(off.code, 200)
  assert.equal(off.body.enabled, false)
  assert.equal(off.body.state.enabled, false)

  const state = await request(web.handler('/dsh-ouk/api'))
  assert.equal(state.body.enabled, false)
  await core.stop()
})
