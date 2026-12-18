import assert from 'node:assert/strict'
import test from 'node:test'

const { registerDeltaApi } = await import('../lib/api.js')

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
      url: '/dsh-ouk-delta/api',
      headers: {},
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

test('delta API surfaces the real RPC startup error and retries in place', async () => {
  const adapter = {
    running: false,
    addr: null,
    accountId: null,
    invite: null,
    dataDir: '/tmp/ouk-delta-test',
    lastError: '找不到可在 android-arm64 上运行的 deltachat-rpc-server。请安装可选依赖 @deltachat/stdio-rpc-server-android-arm64',
    settings: { load: () => ({ all: () => ({}) }) },
    relays: async () => [],
    async stop() { adapter.running = false },
  }
  const record = { state: 'down', error: adapter.lastError, status: { enabled: true } }
  let retried = 0
  const core = {
    enabled: true,
    audit() {},
    adapters: new Map([['delta-chat', record]]),
    isAdapterEnabled: () => true,
    markAdapterDown: (_id, reason) => { record.state = 'down'; record.error = reason },
    async retryAdapter(id) {
      retried += 1
      record.state = 'up'
      record.error = null
      adapter.running = true
      adapter.lastError = ''
      adapter.addr = 'bot@x'
      adapter.accountId = 1
      adapter.invite = 'https://i.delta.chat/#x&a=bot@x'
      return record.status
    },
    async setAdapterEnabled() { return { state: 'up' } },
  }
  const web = fakeWebServer()
  await registerDeltaApi({ ctx: {}, core, adapter: () => adapter, webServer: web, logger: {} })

  const before = await request(web.handler('/dsh-ouk-delta/api'))
  assert.equal(before.code, 200)
  assert.equal(before.body.running, false)
  assert.match(before.body.error, /deltachat-rpc-server/)
  assert.equal(before.body.coreEnabled, true)
  assert.equal(before.body.adapterEnabled, true)

  const restarted = await request(web.handler('/dsh-ouk-delta/api'), { method: 'POST', body: { action: 'restart' } })
  assert.equal(restarted.code, 200)
  assert.equal(retried, 1)
  assert.equal(restarted.body.running, true)
  assert.equal(restarted.body.error, '')
  assert.equal(restarted.body.invite, 'https://i.delta.chat/#x&a=bot@x')
})
