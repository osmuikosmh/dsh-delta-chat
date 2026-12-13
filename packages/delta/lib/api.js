import { DELTA_SETTINGS } from './settings.js'

const API_PATH = '/dsh-ouk-delta/api'

function reply(res, code, value) {
  res.statusCode = code
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(value))
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) { reject(new Error('请求体太大')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** The Delta Chat adapter's own settings page backing. */
export async function registerDeltaApi({ ctx, core, adapter: adapterSource, webServer, logger }) {
  if (!webServer || typeof webServer.register !== 'function') return null
  // Resolve on every request: the core owns the live transport, and a captured
  // instance can be a stale one after the adapter was restarted.
  const adapterOf = () => (typeof adapterSource === 'function' ? adapterSource() : adapterSource)
  const state = async () => {
    const adapter = adapterOf()
    if (!adapter) return { ok: true, running: false, addr: null, accountId: null, invite: null, dataDir: null, transports: [], settings: {}, schema: DELTA_SETTINGS }
    return {
    ok: true,
    running: Boolean(adapter.running),
    addr: adapter.addr || null,
    accountId: adapter.accountId ?? null,
    invite: adapter.invite || null,
    dataDir: adapter.dataDir,
    transports: typeof adapter.relays === 'function' ? await adapter.relays() : [],
    settings: adapter.settings.load().all(),
    schema: DELTA_SETTINGS,
    }
  }

  return webServer.register({
    kind: 'exact',
    path: API_PATH,
    handler: async (req, res) => {
      try {
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)) || '{}')
          if (body.action === 'saveSettings') {
            const values = await adapterOf().settings.save(body.values || {})
            core.audit('delta.settings', { keys: Object.keys(body.values || {}) })
            return reply(res, 200, { ok: true, values, state: await state() })
          }
          if (body.action === 'restart') {
            await adapterOf()?.stop?.().catch(() => {})
            await core.attachAdapter(adapter)
            return reply(res, 200, await state())
          }
          if (body.action === 'stop') {
            await core.detachAdapter(adapter.id).catch(() => {})
            return reply(res, 200, await state())
          }
          return reply(res, 400, { ok: false, error: `未知动作 ${body.action}` })
        }
        return reply(res, 200, await state())
      } catch (error) {
        logger?.warn?.(`[ouk] delta api: ${error?.message || error}`)
        return reply(res, 500, { ok: false, error: String(error?.message || error) })
      }
    },
  })
}
