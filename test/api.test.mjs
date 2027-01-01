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
  assert.deepEqual(first.body.adapters[0].commandPrefixes, { kernel: ['/', '／'], adapter: ['//', '／／'] })
  assert.ok(fs.existsSync(first.body.paths.persona))
  assert.equal(first.body.agentPreset, '')
  assert.equal(first.body.agentPresets.available, false)
  assert.equal(first.body.settings.find((item) => item.key === 'groupWaitSeconds').category, 'basic')
  assert.equal(first.body.settings.find((item) => item.key === 'ownerPermissions').category, 'agent')
  assert.deepEqual(first.body.permissionOptions.map((option) => option.value), ['read-only', 'workspace-write', 'danger-full-access'])

  const saved = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'savePersona', text: '# 新的人格\n' } })
  assert.equal(saved.code, 200)
  assert.equal(saved.body.ok, true)
  assert.equal(fs.readFileSync(path.join(home, 'ouk', 'prompts', 'persona.md'), 'utf8'), '# 新的人格\n')
  assert.equal(saved.body.state.prompts.persona, '# 新的人格\n')

  const conf = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'saveConfig', values: { wakeEveryMinutes: 5, agentPreset: 'standard', groupWaitSeconds: 7, ownerPermissions: 'read-only', bogus: 1 } } })
  assert.equal(conf.code, 200)
  assert.equal(conf.body.values.wakeEveryMinutes, 5)
  assert.equal(conf.body.values.agentPreset, 'standard')
  assert.equal(conf.body.values.groupWaitSeconds, 7)
  assert.equal(conf.body.values.ownerPermissions, 'read-only')
  assert.equal(conf.body.state.agentPreset, 'standard')
  assert.equal(conf.body.values.bogus, undefined, 'unknown keys are dropped')
  assert.equal(first.body.settings.find((f) => f.key === 'wakeEveryMinutes').kind, 'number')

  const off = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'setAdapterEnabled', id: 'loopback', enabled: false } })
  assert.equal(off.code, 200, JSON.stringify(off.body))
  assert.equal(off.body.state.adapters[0].enabled, false, 'the switch needs the flag it is drawn from')
  assert.deepEqual(off.body.state.adapters[0].commandPrefixes, { kernel: ['/', '／'], adapter: ['//', '／／'] })
  const on = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'setAdapterEnabled', id: 'loopback', enabled: true } })
  assert.equal(on.body.state.adapters[0].enabled, true)

  const judge = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'setUtility', selection: { provider: 'p', model: 'm', reasoningEffort: 'high' } } })
  assert.equal(judge.code, 200)
  assert.deepEqual(judge.body.state.defaults.utility, { provider: 'p', model: 'm', reasoningEffort: 'high' })
  assert.equal(judge.body.state.settings.find((f) => f.key === 'utilityModel').hidden, true)

  const prefilter = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'setPrefilter', selection: { provider: 'p', model: 'm', reasoningEffort: 'low' } } })
  assert.equal(prefilter.code, 200)
  assert.deepEqual(prefilter.body.state.defaults.prefilter, { provider: 'p', model: 'm', reasoningEffort: 'low' })
  assert.equal(prefilter.body.state.settings.find((f) => f.key === 'prefilterModel').hidden, true)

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
  assert.equal(state.body.adapters[0].enabled, false, 'a paused adapter is drawn as off')

  // Flipping the adapter while the kernel is off must not pretend it started.
  const adapterOn = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'setAdapterEnabled', id: 'loopback', enabled: true } })
  assert.equal(adapterOn.code, 200)
  assert.equal(adapterOn.body.state.adapters[0].state, 'disabled')
  assert.equal(adapterOn.body.state.adapters[0].enabled, false)

  await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'setEnabled', enabled: true } })
  const back = await request(web.handler('/dsh-ouk/api'))
  assert.equal(back.body.adapters[0].enabled, true)
  assert.equal(back.body.adapters[0].state, 'up')
  await core.stop()
})


test('adapter factories that never started report unknown command prefixes', async () => {
  const home = tempDir('ouk-api-prefix-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  core.state.adapterEnabled ||= {}
  core.state.adapterEnabled.ghost = false
  await core.save()
  core.registerAdapter('ghost', async () => loopbackAdapter({ id: 'ghost' }))
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  const state = await request(web.handler('/dsh-ouk/api'))
  const ghost = state.body.adapters.find((item) => item.id === 'ghost')
  assert.ok(ghost, 'the disabled factory still gets an adapter card')
  assert.equal(ghost.state, 'disabled')
  assert.equal(ghost.commandPrefixes, null, 'there is no adapter instance to ask before it starts')
  await core.stop()
})

test('memory sections are paged and editable', async () => {
  const home = tempDir('ouk-api-mem2-')
  process.env.DSH_HOME = home
  const { appendHistory } = await import('../lib/history.js')
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  await core.attachAdapter(loopbackAdapter())
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'a@b', name: '小明' })
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '小明' })
  conversation.personId = person.personId
  appendHistory(conversation, { role: 'friend', text: '第一句', ts: 1 })
  appendHistory(conversation, { role: 'me', text: '第二句', ts: 2 })

  const page = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'readMemory', personId: person.personId, section: 'items', offset: 0, limit: 8 } })
  assert.equal(page.code, 200)
  assert.equal(Array.isArray(page.body.items), true)

  const saved = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST',
    body: { action: 'saveMemoryItem', personId: person.personId, text: '喜欢猫', level: 2, weight: 300, triggers: ['猫'] },
  })
  assert.equal(saved.code, 200)
  assert.equal(saved.body.item.weight, 300)
  assert.deepEqual(saved.body.item.triggers, ['猫'])
  assert.ok(core.person(person.personId).memoryVersion >= 1, 'manual memory edits bump the version used by reflection')

  const history = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'readMemory', personId: person.personId, section: 'history', offset: 0, limit: 10 } })
  assert.equal(history.body.total, 2)
  assert.equal(history.body.items[0].text, '第二句')

  const edited = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST',
    body: { action: 'editHistoryEntry', personId: person.personId, seq: history.body.items[0].seq, text: '改过了' },
  })
  assert.equal(edited.code, 200, JSON.stringify(edited.body))
  assert.equal(core.conversation('loopback', 'c1').history.at(-1).text, '改过了')

  const removed = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'deleteMemoryItem', personId: person.personId, id: saved.body.item.id } })
  assert.equal(removed.code, 200)
  assert.ok(core.person(person.personId).memoryVersion >= 2)
  await core.stop()
})

test('global knowledge is exposed and editable through the memory API', async () => {
  const home = tempDir('ouk-api-global-')
  process.env.DSH_HOME = home
  const { knowledgeItems } = await import('../lib/knowledge.js')
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })

  const saved = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST',
    body: {
      action: 'saveMemoryItem', personId: 'global', text: 'B 站空间可以查 UP 主',
      level: 2, weight: 200, triggers: ['B站', 'UP主'],
    },
  })
  assert.equal(saved.code, 200, JSON.stringify(saved.body))
  assert.ok(knowledgeItems(core.state).some((item) => item.text === 'B 站空间可以查 UP 主'))

  const page = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'readMemory', personId: 'global', section: 'items' },
  })
  assert.equal(page.body.total, 1)
  assert.equal(page.body.items[0].text, 'B 站空间可以查 UP 主')

  const state = await request(web.handler('/dsh-ouk/api'))
  assert.equal(state.body.knowledgeCount, 1)

  const removed = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'deleteMemoryItem', personId: 'global', id: saved.body.item.id },
  })
  assert.equal(removed.code, 200, JSON.stringify(removed.body))
  assert.equal(knowledgeItems(core.state).length, 0)
  await core.stop()
})

test('memory counts are available before a section is expanded', async () => {
  const home = tempDir('ouk-api-stats-')
  process.env.DSH_HOME = home
  const { appendHistory } = await import('../lib/history.js')
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  await core.attachAdapter(loopbackAdapter())
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'a@b', name: '小明' })
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '小明' })
  conversation.personId = person.personId
  appendHistory(conversation, { role: 'friend', text: '一句', ts: 1 })
  core.person(person.personId).longMemory = '记得这句'

  const state = await request(web.handler('/dsh-ouk/api'))
  const card = state.body.people.find((item) => item.id === person.personId)
  assert.equal(card.historyCount, 1)
  assert.equal(card.longMemoryChars, 4)

  const stats = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'readMemory', personId: person.personId, section: 'stats' } })
  assert.equal(stats.body.history, 1)
  assert.equal(stats.body.longMemoryChars, 4)
  await core.stop()
})

test('merged people keep every source transcript and edit by conversation key', async () => {
  const home = tempDir('ouk-api-merged-memory-')
  process.env.DSH_HOME = home
  const { appendHistory } = await import('../lib/history.js')
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  await core.attachAdapter(loopbackAdapter())
  await core.attachAdapter(loopbackAdapter({ id: 'other', displayName: 'Other' }))
  const to = core.resolvePerson({ adapterId: 'loopback', address: 'to@x', name: '原用户' })
  const from = core.resolvePerson({ adapterId: 'other', address: 'from@y', name: '用户a' })
  const convTo = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '原用户' })
  const convFrom = core.ensureConversation({ adapterId: 'other', chatId: 'c2', name: '用户a' })
  convTo.personId = to.personId
  convFrom.personId = from.personId
  appendHistory(convTo, { role: 'friend', text: '原来的一句', ts: 1 })
  appendHistory(convFrom, { role: 'friend', text: '合并来的一句', ts: 2 })

  const merged = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'mergePeople', fromId: from.personId, toId: to.personId },
  })
  assert.equal(merged.code, 200, JSON.stringify(merged.body))
  const card = merged.body.state.people.find((item) => item.id === to.personId)
  assert.deepEqual(card.mergedUsers, [{ id: from.personId, name: '用户a' }])
  assert.equal(card.historyCount, 2)

  const stats = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'readMemory', personId: to.personId, section: 'stats' },
  })
  assert.equal(stats.body.history, 2)

  const history = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'readMemory', personId: to.personId, section: 'history', offset: 0, limit: 10 },
  })
  assert.equal(history.body.total, 2)
  assert.deepEqual(history.body.sources, [
    { id: to.personId, name: '原用户', count: 1 },
    { id: from.personId, name: '用户a', count: 1 },
  ])
  const fromEntry = history.body.items.find((item) => item.text === '合并来的一句')
  const toEntry = history.body.items.find((item) => item.text === '原来的一句')
  assert.equal(fromEntry.conversationKey, convFrom.key)
  assert.equal(fromEntry.sourceId, from.personId)
  assert.equal(fromEntry.sourceName, '用户a')
  assert.equal(toEntry.conversationKey, convTo.key)
  assert.equal(toEntry.sourceId, to.personId)

  const filtered = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'readMemory', personId: to.personId, section: 'history', sourceId: from.personId, offset: 0, limit: 10 },
  })
  assert.equal(filtered.body.total, 1)
  assert.equal(filtered.body.items[0].text, '合并来的一句')

  const edited = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'editHistoryEntry', personId: to.personId, conversationKey: convTo.key, seq: toEntry.seq, text: '改过原用户那句' },
  })
  assert.equal(edited.code, 200, JSON.stringify(edited.body))
  assert.equal(convTo.history[0].text, '改过原用户那句')
  assert.equal(convFrom.history[0].text, '合并来的一句')

  const wrongKey = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'editHistoryEntry', personId: to.personId, conversationKey: 'other:c9', seq: fromEntry.seq, text: '不该改' },
  })
  assert.equal(wrongKey.code, 404)
  assert.match(wrongKey.body.error, /没有这个原文会话/)

  const removed = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'deleteHistoryEntry', personId: to.personId, conversationKey: convFrom.key, seq: fromEntry.seq },
  })
  assert.equal(removed.code, 200)
  assert.equal(convFrom.history.length, 0)
  assert.equal(convTo.history.length, 1)
  await core.stop()
})

test('older merged transcripts fall back to per-conversation source labels', async () => {
  const home = tempDir('ouk-api-legacy-merged-')
  process.env.DSH_HOME = home
  const { appendHistory } = await import('../lib/history.js')
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  await core.attachAdapter(loopbackAdapter())
  await core.attachAdapter(loopbackAdapter({ id: 'other', displayName: 'Other' }))
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'old@x', name: '当前名' })
  const first = core.ensureConversation({ adapterId: 'loopback', chatId: 'old' })
  const second = core.ensureConversation({ adapterId: 'other', chatId: 'qq' })
  first.personId = person.personId
  second.personId = person.personId
  first.lastIncomingAt = 100
  second.lastIncomingAt = 200
  appendHistory(first, { role: 'friend', text: '旧来源那句', name: '旧用户', ts: 1 })
  appendHistory(second, { role: 'friend', text: '当前来源那句', name: '当前名', ts: 2 })

  const state = await request(web.handler('/dsh-ouk/api'))
  const card = state.body.people.find((item) => item.id === person.personId)
  assert.deepEqual(card.mergedUsers.map((item) => item.name), ['旧用户'])
  assert.equal(card.historyCount, 2)

  const history = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'readMemory', personId: person.personId, section: 'history', offset: 0, limit: 10 },
  })
  assert.equal(history.body.total, 2)
  assert.deepEqual(history.body.sources.map((item) => item.name), ['当前名', '旧用户'])
  assert.equal(history.body.items.find((item) => item.text === '旧来源那句').sourceName, '旧用户')
  assert.equal(history.body.items.find((item) => item.text === '当前来源那句').sourceName, '当前名')

  const oldSource = history.body.sources.find((item) => item.name === '旧用户')
  const filtered = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'readMemory', personId: person.personId, section: 'history', sourceId: oldSource.id, offset: 0, limit: 10 },
  })
  assert.equal(filtered.body.total, 1)
  assert.equal(filtered.body.items[0].text, '旧来源那句')
  await core.stop()
})

test('attachments are listed in the transcript and served from the workspace', async () => {
  const home = tempDir('ouk-api-file-')
  process.env.DSH_HOME = home
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { appendHistory } = await import('../lib/history.js')
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  await core.attachAdapter(loopbackAdapter())
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'a@b', name: '小明' })
  const conversation = core.ensureConversation({ adapterId: 'loopback', chatId: 'c1', name: '小明' })
  conversation.personId = person.personId
  const inbox = path.join(core.personDir(person.personId), 'workspace', 'inbox')
  fs.mkdirSync(inbox, { recursive: true })
  fs.writeFileSync(path.join(inbox, '猫.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  appendHistory(conversation, {
    role: 'friend',
    text: '看猫',
    ts: 10,
    attachments: [{ name: '猫.png', path: path.join(inbox, '猫.png'), size: 4 }],
    quote: { text: '前一句', author: '大肥鱼' },
  })

  const history = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'readMemory', personId: person.personId, section: 'history', offset: 0, limit: 5 } })
  const entry = history.body.items[0]
  assert.equal(entry.quote.text, '前一句')
  assert.equal(entry.attachments[0].kind, 'image')
  assert.equal(entry.attachments[0].name, '猫.png')
  assert.equal(entry.attachments[0].exists, true)

  const url = new URL(entry.attachments[0].url, 'http://local')
  const handler = web.handler('/dsh-ouk/api/file')
  const chunks = []
  const res = {
    setHeader(name, value) { this.headers = { ...(this.headers || {}), [name]: value } },
    end(chunk) { if (chunk) chunks.push(String(chunk)) },
    on() {},
  }
  handler({ url: url.pathname + url.search, headers: {}, on() {} }, res)
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(res.statusCode, 200)
  assert.match(String(res.headers['Content-Type']), /image\/png/)
  await core.stop()
})

test('scheduled timers are listed and can be cancelled from the settings page', async () => {
  const home = tempDir('ouk-api-sched-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  core.schedules ||= { add: () => null, cancel: (id) => null, list: () => core.state.schedules || [] }
  core.state.schedules = [{
    id: 'abc-123',
    conversationKey: 'loopback:c1',
    adapterId: 'loopback',
    chatId: 'c1',
    text: '提醒我喝水',
    at: Date.now() + 20 * 60_000,
    everySeconds: 1200,
  }]
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  const handler = web.handler('/dsh-ouk/api')

  const listed = await request(handler)
  assert.equal(listed.body.schedules.length, 1)
  assert.equal(listed.body.schedules[0].text, '提醒我喝水')
  assert.equal(listed.body.schedules[0].everySeconds, 1200)

  const core2 = core
  core2.schedules = { cancel: (id) => { core2.state.schedules = core2.state.schedules.filter((item) => item.id !== id); return { id } } }
  const cancelled = await request(handler, { method: 'POST', body: { action: 'cancelSchedule', id: 'abc-123' } })
  assert.equal(cancelled.body.ok, true)
  assert.equal(cancelled.body.state.schedules.length, 0)
})

test('a schedule can be created and edited from the settings page', async () => {
  const home = tempDir('ouk-api-sched2-')
  process.env.DSH_HOME = home
  const { ScheduleBook } = await import('../lib/schedule.js')
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  core.schedules = new ScheduleBook(core)
  await core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'c1', name: 'Chat' },
    sender: { id: 'u1', address: 'a@b', name: 'A' },
    message: { id: 'm1', text: 'hi', at: Date.now() },
  })
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  const handler = web.handler('/dsh-ouk/api')
  const conversationKey = Object.keys(core.state.conversations)[0]
  assert.ok(conversationKey, 'a conversation exists')

  const at = new Date(Date.now() + 45 * 60_000).toISOString()
  const created = await request(handler, { method: 'POST', body: { action: 'saveSchedule', conversationKey, at, text: '提醒他喝水', everySeconds: 1200 } })
  assert.equal(created.body.ok, true)
  assert.equal(created.body.state.schedules.length, 1)
  const id = created.body.state.schedules[0].id

  const later = new Date(Date.now() + 10 * 60_000).toISOString()
  const edited = await request(handler, { method: 'POST', body: { action: 'saveSchedule', id, conversationKey, at: later, text: '提醒他吃饭', everySeconds: null } })
  assert.equal(edited.body.state.schedules.length, 1)
  assert.equal(edited.body.state.schedules[0].text, '提醒他吃饭')
  assert.equal(edited.body.state.schedules[0].everySeconds, 0)
})

test('memory item and history writes reject invalid fields on the server', async () => {
  const home = tempDir('ouk-api-validate-mem-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  const handler = web.handler('/dsh-ouk/api')
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'v@b', name: 'V' })
  const post = (body) => request(handler, { method: 'POST', body })

  for (const [label, body] of [
    ['empty text', { text: '   ', level: 1, weight: 10, triggers: [] }],
    ['text too long', { text: 'x'.repeat(2001), level: 1, weight: 10, triggers: [] }],
    ['level zero', { text: 'ok', level: 0, weight: 10, triggers: [] }],
    ['level too high', { text: 'ok', level: 4, weight: 10, triggers: [] }],
    ['level not integer', { text: 'ok', level: 1.5, weight: 10, triggers: [] }],
    ['weight too high', { text: 'ok', level: 1, weight: 1001, triggers: [] }],
    ['weight negative', { text: 'ok', level: 1, weight: -1, triggers: [] }],
    ['weight not integer', { text: 'ok', level: 1, weight: 1.5, triggers: [] }],
    ['weight empty', { text: 'ok', level: 1, weight: '', triggers: [] }],
    ['level empty', { text: 'ok', level: '', weight: 1, triggers: [] }],
    ['too many triggers', { text: 'ok', level: 1, weight: 10, triggers: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }],
    ['trigger too long', { text: 'ok', level: 1, weight: 10, triggers: ['x'.repeat(33)] }],
    ['empty trigger', { text: 'ok', level: 1, weight: 10, triggers: [' '] }],
  ]) {
    const res = await post({ action: 'saveMemoryItem', personId: person.personId, ...body })
    assert.equal(res.code, 400, label)
    assert.equal(res.body.ok, false, label)
  }
  assert.equal((core.person(person.personId).memories?.items || []).length, 0, 'nothing was written')

  const good = await post({ action: 'saveMemoryItem', personId: person.personId, text: '喜欢喝茶', level: 2, weight: 250, triggers: ['茶'] })
  assert.equal(good.code, 200)
  const id = good.body.item.id

  const unknown = await post({ action: 'saveMemoryItem', personId: person.personId, id: 'missing', text: 'x', level: 1, weight: 1, triggers: [] })
  assert.equal(unknown.code, 404)
  const badEdit = await post({ action: 'saveMemoryItem', personId: person.personId, id, text: '改', level: 9, weight: 1, triggers: [] })
  assert.equal(badEdit.code, 400)
  assert.equal(core.person(person.personId).memories.items.find((item) => item.id === id).level, 2, 'rejected edit left the item alone')

  const long = await post({ action: 'setPersonLongMemory', personId: person.personId, text: 'x'.repeat(20001) })
  assert.equal(long.code, 400)
})

test('schedule writes reject missing target and bad fields on the server', async () => {
  const home = tempDir('ouk-api-validate-sched-')
  process.env.DSH_HOME = home
  const { ScheduleBook } = await import('../lib/schedule.js')
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  core.schedules = new ScheduleBook(core)
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  const handler = web.handler('/dsh-ouk/api')
  const post = (body) => request(handler, { method: 'POST', body })
  const at = new Date(Date.now() + 3600_000).toISOString()

  const noTarget = await post({ action: 'saveSchedule', conversationKey: '', at, text: '提醒', everySeconds: null })
  assert.equal(noTarget.code, 400)
  assert.equal(noTarget.body.ok, false)

  await core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'c1', name: 'Chat' },
    sender: { id: 'u1', address: 's@b', name: 'S' },
    message: { id: 'm1', text: 'hi', at: Date.now() },
  })
  const key = Object.keys(core.state.conversations)[0]

  for (const [label, body] of [
    ['missing target', { conversationKey: 'nope', at, text: '提醒', everySeconds: null }],
    ['empty text', { conversationKey: key, at, text: '  ', everySeconds: null }],
    ['text too long', { conversationKey: key, at, text: 'x'.repeat(1001), everySeconds: null }],
    ['past time', { conversationKey: key, at: new Date(Date.now() - 1000).toISOString(), text: '提醒', everySeconds: null }],
    ['bad time', { conversationKey: key, at: 'not-a-time', text: '提醒', everySeconds: null }],
    ['bad repeat', { conversationKey: key, at, text: '提醒', everySeconds: 15 }],
    ['fractional repeat', { conversationKey: key, at, text: '提醒', everySeconds: 90.5 }],
  ]) {
    const res = await post({ action: 'saveSchedule', ...body })
    assert.equal(res.code, 400, label)
    assert.equal(res.body.ok, false, label)
  }
  assert.equal((core.state.schedules || []).length, 0, 'no invalid schedule was stored')

  const created = await post({ action: 'saveSchedule', conversationKey: key, at, text: '提醒', everySeconds: 600 })
  assert.equal(created.code, 200)
  const id = core.state.schedules[0].id
  const badEdit = await post({ action: 'saveSchedule', id, conversationKey: key, at, text: '', everySeconds: 600 })
  assert.equal(badEdit.code, 400)
  assert.equal(core.state.schedules[0].text, '提醒', 'rejected edit left the schedule alone')

  // The model-facing tool shares the same checks.
  const { ScheduleBook: Book } = await import('../lib/schedule.js')
  const book = new Book(core)
  assert.throws(() => book.add({ conversationKey: key, adapterId: 'loopback', chatId: 'c1', text: '', at }), /empty text/)
  assert.throws(() => book.add({ conversationKey: 'nope', adapterId: 'loopback', chatId: 'c1', text: 'x', at }), /no target/)
  assert.throws(() => book.add({ conversationKey: key, adapterId: 'loopback', chatId: 'c1', text: 'x', at, everySeconds: 5 }), /bad repeat/)
})

test('the API installs the bundled skill, saves limits and exposes translation status', async () => {
  const home = tempDir('ouk-skill-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  await core.attachAdapter(loopbackAdapter())

  const post = (body) => request(web.handler('/dsh-ouk/api'), { method: 'POST', body })
  const first = await request(web.handler('/dsh-ouk/api'))
  assert.equal(first.body.skill.installed, false)
  assert.equal(first.body.personaEnglish.needsEnglish, true, 'the shipped persona has no English cache yet')
  assert.equal(first.body.prompts.limits, fs.readFileSync(path.join(home, 'ouk', 'prompts', 'limits.md'), 'utf8'))

  const installed = await post({ action: 'installSkill' })
  assert.equal(installed.code, 200)
  const target = path.join(home, 'skills', 'ouk-adapter-dev', 'SKILL.md')
  assert.ok(fs.existsSync(target), 'skill directory is created before copying')
  assert.match(fs.readFileSync(target, 'utf8'), /name: ouk-adapter-dev/)
  assert.equal(installed.body.state.skill.installed, true)

  const limits = await post({ action: 'saveLimits', text: '- 别乱动文件' })
  assert.equal(limits.code, 200)
  assert.equal(fs.readFileSync(path.join(home, 'ouk', 'prompts', 'limits.md'), 'utf8'), '- 别乱动文件')
  assert.equal(limits.body.state.prompts.limits, '- 别乱动文件')
  assert.equal(limits.body.state.personaEnglish.needsLimitsEnglish, true)

  const tr = await post({ action: 'translatePrompts', force: false })
  assert.equal(tr.code, 200)
  assert.equal(tr.body.ok, true)
  assert.equal(typeof tr.body.started, 'boolean')
  await core.stop()
})

test('self-evolution state, manual reflection and promotion are exposed over the API', async () => {
  const home = tempDir('ouk-api-evolve-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'evolve@x', name: '阿岚' })
  const called = []
  core.selfEvolver = {
    status: () => ({
      enabled: true, skills: false, nudge: true, dailyCalls: 100, callsToday: 2,
      rules: ['对方忙时只回一句'], drafts: [{ id: 'd1', name: '周报', status: 'draft', owner: true }],
      people: [{ id: person.personId, name: '阿岚', lastAt: 123, lessons: 1, memoryChars: 10 }],
    }),
    reflectNow: async (args) => { called.push(['reflect', args]); return { ok: true, applied: 1 } },
    consolidate: async (args) => { called.push(['consolidate', args]); return { ok: true, results: [] } },
    promoteSkill: async (args) => {
      called.push(['promote', args])
      return args.id === 'd1' ? { ok: true, target: '/tmp/SKILL.md' } : { ok: false, error: 'bad draft' }
    },
  }
  const state = await request(web.handler('/dsh-ouk/api'))
  assert.equal(state.code, 200)
  assert.equal(state.body.evolve.callsToday, 2)
  assert.equal(state.body.evolve.people[0].name, '阿岚')

  const read = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'readEvolve' } })
  assert.equal(read.code, 200)
  assert.equal(read.body.evolve.rules[0], '对方忙时只回一句')

  const missing = await request(web.handler('/dsh-ouk/api'), { method: 'POST', body: { action: 'runEvolve', kind: 'reflect' } })
  assert.equal(missing.code, 400)

  const reflected = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'runEvolve', kind: 'reflect', personId: person.personId },
  })
  assert.equal(reflected.code, 200)
  assert.equal(reflected.body.ok, true)
  assert.deepEqual(called[0][0], 'reflect')
  assert.equal(called[0][1].personId, person.personId)

  const consolidated = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'runEvolve', kind: 'consolidate' },
  })
  assert.equal(consolidated.code, 200)
  assert.equal(called[1][0], 'consolidate')

  const promoted = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'promoteSkill', id: 'd1' },
  })
  assert.equal(promoted.code, 200)
  assert.equal(promoted.body.ok, true)
  const badDraft = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'promoteSkill', id: 'nope' },
  })
  assert.equal(badDraft.code, 400)
  await core.stop()
})

test('deleting a person through the API requires confirm and reports adapter results', async () => {
  const home = tempDir('ouk-api-delete-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  const calls = []
  const adapter = loopbackAdapter()
  adapter.deleteUser = async (payload) => {
    calls.push(payload)
    return { deleted: 1, missing: 0 }
  }
  await core.attachAdapter(adapter)
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'friend@x', name: '小明' })

  const refused = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'deletePerson', personId: person.personId, scope: 'all' },
  })
  assert.equal(refused.code, 400)
  assert.match(refused.body.error, /二次确认/)
  assert.equal(calls.length, 0)
  assert.ok(core.person(person.personId))

  const adapterOnly = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'deletePerson', personId: person.personId, scope: 'adapter', confirm: true },
  })
  assert.equal(adapterOnly.code, 200, JSON.stringify(adapterOnly.body))
  assert.equal(calls.length, 1)
  assert.ok(core.person(person.personId))
  assert.match(adapterOnly.body.result.summary, /内核用户「小明」保留/)
  assert.ok(adapterOnly.body.state.people.some((item) => item.id === person.personId))

  const all = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'deletePerson', personId: person.personId, scope: 'all', confirm: true },
  })
  assert.equal(all.code, 200, JSON.stringify(all.body))
  assert.equal(calls.length, 2)
  assert.equal(core.person(person.personId), null)
  assert.equal(all.body.state.people.some((item) => item.id === person.personId), false)
  assert.match(all.body.result.summary, /内核用户「小明」已删除/)
  await core.stop()
})

test('merging people through the API uses kernel user ids', async () => {
  const home = tempDir('ouk-api-merge-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  await core.attachAdapter(loopbackAdapter())
  const from = core.resolvePerson({ adapterId: 'loopback', address: 'from@x', name: '被合并' })
  const to = core.resolvePerson({ adapterId: 'loopback', address: 'to@x', name: '保留' })

  const merged = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'mergePeople', fromId: from.personId, toId: to.personId },
  })
  assert.equal(merged.code, 200, JSON.stringify(merged.body))
  assert.equal(core.person(from.personId), null)
  assert.ok(core.person(to.personId).identities.some((identity) => identity.address === 'from@x'))
  assert.equal(merged.body.state.people.some((person) => person.id === from.personId), false)

  const invalid = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'mergePeople', fromId: '', toId: to.personId },
  })
  assert.equal(invalid.code, 400)
  assert.match(invalid.body.error, /需要源用户 id 和目标用户 id/)
  const missing = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'mergePeople', fromId: 'nope', toId: to.personId },
  })
  assert.equal(missing.code, 400)
  assert.match(missing.body.error, /找不到用户 nope/)
  const self = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST', body: { action: 'mergePeople', fromId: to.personId, toId: to.personId },
  })
  assert.equal(self.code, 400)
  assert.match(self.body.error, /不能和自己合并/)
  await core.stop()
})

test('the API routes are disposed so a plugin reload can register them again', async () => {
  const home = tempDir('ouk-api-reload-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const routes = new Map()
  const web = {
    register(def) {
      if (routes.has(def.path)) throw new Error(`duplicate route ${def.path}`)
      routes.set(def.path, def.handler)
      return () => routes.delete(def.path)
    },
  }
  const dispose = registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  assert.equal(typeof dispose, 'function')
  assert.ok(routes.has('/dsh-ouk/api'))
  assert.ok(routes.has('/dsh-ouk/api/file'))
  assert.throws(() => registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} }), /duplicate route/)
  dispose()
  assert.equal(routes.has('/dsh-ouk/api'), false)
  assert.equal(routes.has('/dsh-ouk/api/file'), false)
  const disposeAgain = registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  assert.equal(typeof disposeAgain, 'function')
  disposeAgain()
  await core.stop()
})

test('group chats are exposed on the user page with editable group memory', async () => {
  const home = tempDir('ouk-api-groups-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  await core.attachAdapter(loopbackAdapter({ capabilities: { groups: true } }))
  const members = [
    { id: 'u-a', address: 'a@x', name: '小明' },
    { id: 'u-b', address: 'b@x', name: '小红' },
  ]
  core.receiveMessage({
    adapterId: 'loopback',
    chat: { id: 'g1', name: '周末群', isGroup: true, members },
    sender: { id: 'u-a', address: 'a@x', name: '小明' },
    message: { id: 'm1', text: '周末爬山吗', at: Date.now(), addressed: true },
  })
  const conversation = core.conversation('loopback', 'g1')
  const group = core.person(conversation.personId)
  conversation.history.push({ role: 'friend', name: '小明', text: '周末爬山吗', seq: 1, ts: Date.now() })
  conversation.historySeq = 1
  await core.save()
  const post = (body) => request(web.handler('/dsh-ouk/api'), { method: 'POST', body })

  const first = await request(web.handler('/dsh-ouk/api'))
  assert.equal(first.code, 200)
  assert.equal(first.body.people.some((person) => person.id === group.id), false)
  const card = first.body.groups.find((item) => item.id === group.id)
  assert.equal(card.kind, 'group')
  assert.equal(card.name, '周末群')
  assert.equal(card.members, 2)
  assert.equal(card.historyCount, 1)
  assert.equal(first.body.prompts.style, undefined)
  assert.equal(first.body.paths.style, undefined)

  const item = await post({ action: 'saveMemoryItem', personId: group.id, text: '这个群周末常聊爬山', level: '1', weight: '100', triggers: ['爬山'] })
  assert.equal(item.code, 200, JSON.stringify(item.body))
  const items = await post({ action: 'readMemory', personId: group.id, section: 'items' })
  assert.equal(items.body.items.some((entry) => entry.text === '这个群周末常聊爬山'), true)
  const long = await post({ action: 'setPersonLongMemory', personId: group.id, text: '群里的长期约定' })
  assert.equal(long.code, 200)
  assert.equal(long.body.state.groups.find((groupCard) => groupCard.id === group.id).longMemoryChars, '群里的长期约定'.length)
  const history = await post({ action: 'readMemory', personId: group.id, section: 'history', limit: 10 })
  assert.equal(history.body.items[0].text, '周末爬山吗')
  assert.equal(history.body.items[0].name, '小明')
  assert.equal(history.body.sources[0].name, '周末群')
  const style = await post({ action: 'saveStyle', text: 'unused' })
  assert.equal(style.code, 400)

  const peopleBefore = first.body.people.length
  const adapterScope = await post({ action: 'deletePerson', personId: group.id, scope: 'adapter', confirm: true })
  assert.equal(adapterScope.code, 400)
  const deleted = await post({ action: 'deletePerson', personId: group.id, scope: 'all', confirm: true })
  assert.equal(deleted.code, 200, JSON.stringify(deleted.body))
  assert.match(deleted.body.result.summary, /群聊「周末群」已删除/)
  assert.equal(deleted.body.state.groups.some((groupCard) => groupCard.id === group.id), false)
  assert.equal(deleted.body.state.people.length, peopleBefore)
  assert.equal(deleted.body.state.conversations.some((item) => item.isGroup), false)
  assert.equal(fs.existsSync(core.personDir(group.id)), false)
  await core.stop()
})

test('person tags API stores short labels and rejects punctuation', async () => {
  const home = tempDir('ouk-api-tags-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  const handler = web.handler('/dsh-ouk/api')
  const person = core.resolvePerson({ adapterId: 'loopback', address: 'tag@b', name: 'T' })
  const post = (body) => request(handler, { method: 'POST', body })

  const saved = await post({ action: 'savePersonTags', personId: person.personId, tags: ['学生', '喜欢猫', '学生'] })
  assert.equal(saved.code, 200)
  assert.deepEqual(core.person(person.personId).tags, ['学生', '喜欢猫'])
  const state = await request(handler)
  assert.deepEqual(state.body.people.find((item) => item.id === person.personId).tags, ['学生', '喜欢猫'])

  const bad = await post({ action: 'savePersonTags', personId: person.personId, tags: ['喜欢,猫'] })
  assert.equal(bad.code, 400)
  assert.deepEqual(core.person(person.personId).tags, ['学生', '喜欢猫'])
  await core.stop()
})

test('the settings API exposes clearCache per selected workspace', async () => {
  const home = tempDir('ouk-api-clear-cache-')
  process.env.DSH_HOME = home
  const core = new OukCore({ logger: { warn() {} } })
  await core.start()
  const calls = []
  core.clearCache = async (options) => {
    calls.push(options)
    return { ok: true, summary: '清理完成' }
  }
  const web = fakeWebServer()
  await registerCoreApi({ ctx: { get: () => null }, core, webServer: web, logger: {} })
  const result = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST',
    body: { action: 'clearCache', personId: 'p-test' },
  })
  assert.equal(result.code, 200)
  assert.equal(result.body.ok, true)
  assert.equal(result.body.result.summary, '清理完成')
  assert.deepEqual(calls, [{ personId: 'p-test' }])
  const confirm = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST',
    body: { action: 'confirmClearCache', personId: 'p-test' },
  })
  assert.equal(confirm.code, 200)
  assert.equal(confirm.body.result.summary, '清理完成')
  const cancel = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST',
    body: { action: 'cancelClearCache', personId: 'p-test' },
  })
  assert.equal(cancel.code, 200)
  assert.deepEqual(calls, [
    { personId: 'p-test' },
    { personId: 'p-test', confirm: true },
    { personId: 'p-test', cancel: true },
  ])
  const missing = await request(web.handler('/dsh-ouk/api'), {
    method: 'POST',
    body: { action: 'clearCache' },
  })
  assert.equal(missing.code, 400)
  assert.equal(calls.length, 3)
  await core.stop()
})
