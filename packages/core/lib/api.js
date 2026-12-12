import fs from 'node:fs/promises'
import path from 'node:path'

import { CORE_SETTINGS } from './settings.js'
import { replaceTranscript } from './history.js'

const API_PATH = '/dsh-ouk/api'

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体太大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function reply(res, code, value) {
  res.statusCode = code
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(value))
}

function forbidden(ctx, req) {
  try {
    const fence = typeof ctx.get === 'function' ? ctx.get('connection') : null
    if (!fence || typeof fence.requestRejection !== 'function') return 0
    const code = fence.requestRejection(req)
    if (!code) return 0
    if (String(req.headers?.['sec-fetch-site'] || '') === 'same-origin') return 0
    return Number(code) || 403
  } catch {
    return 403
  }
}

/**
 * The settings page talks to the core through this one route. It is the only
 * place the browser half can read files or write prompts; everything it returns
 * is derived from core state, never from a transport.
 */
export async function registerCoreApi({ ctx, core, webServer, logger }) {
  if (!webServer || typeof webServer.register !== 'function') return null
  const personaFile = path.join(core.root, 'prompts', 'persona.md')
  const styleFile = path.join(core.root, 'prompts', 'style.md')

  const stream = (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.write('retry: 2000\n\n')
    const send = (event, data) => {
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) } catch {}
    }
    send('ready', { ok: true })
    const off = core.onChange((change) => send('change', change))
    const ping = setInterval(() => { try { res.write(': ping\n\n') } catch {} }, 25_000)
    ping.unref?.()
    const close = () => { clearInterval(ping); off(); try { res.end() } catch {} }
    req.on?.('close', close)
    res.on?.('close', close)
    return undefined
  }

  const state = async () => {
    // Settings may have been seeded or edited on disk since boot; the page
    // always shows what is actually there.
    core.settings.load()
    return stateBody()
  }

  const stateBody = async () => ({
    ok: true,
    enabled: core.enabled,
    running: core.running,
    root: core.root,
    status: core.statusText(),
    // Until an owner is bound the page shows the code to give that person.
    pairCode: core.ownerPerson() ? "" : String(core.state.pairCode || ""),
    adapters: [...core.adapters.values()].map((record) => ({
      id: record.id,
      // The switch is driven by this flag: an adapter can be stopped because
      // the user turned it off, and the page must show it off.
      enabled: core.isAdapterEnabled(record.id),
      state: record.state,
      addr: record.adapter.addr || null,
      invite: record.adapter.invite || null,
      dataDir: record.adapter.dataDir || null,
      capabilities: record.capabilities,
    })),
    people: Object.values(core.state.people).map((person) => ({
      id: person.id,
      name: person.name,
      isOwner: Boolean(person.isOwner),
      identities: person.identities || [],
      model: person.model || null,
      // Memory is not shipped with the status payload: the page asks for it
      // only when someone opens the editor (see `readMemory`).
      memoryCount: Object.keys(person.memories || {}).length,
    })),
    defaults: { model: core.defaultSelection(), utility: core.utilitySelection() },
    catalog: await core.modelCatalog(),
    conversations: Object.values(core.state.conversations).map((conversation) => ({
      sessionId: conversation.sessionId || null,
      key: conversation.key,
      adapterId: conversation.adapterId,
      chatId: conversation.chatId,
      name: conversation.name,
      isGroup: Boolean(conversation.isGroup),
      personId: conversation.personId,
      turns: (conversation.history || []).length,
      mood: conversation.mood || '',
      lastIncomingAt: conversation.lastIncomingAt || 0,
    })),
    config: core.settings.all(),
    settings: CORE_SETTINGS,
    prompts: {
      persona: await fs.readFile(personaFile, 'utf8').catch(() => ''),
      style: await fs.readFile(styleFile, 'utf8').catch(() => ''),
    },
    paths: { root: core.root, persona: personaFile, style: styleFile, state: core.stateFile },
  })

  return webServer.register({
    kind: 'exact',
    path: API_PATH,
    handler: async (req, res) => {
      if (forbidden(ctx, req)) return reply(res, 403, { ok: false, error: 'forbidden' })
      // Long-lived stream: adapters announce their own up/down, and the page
      // refreshes the moment that happens instead of waiting for a poll.
      if (String(req.url || '').includes('stream=1')) return stream(req, res)
      // The settings page may be opened before the plugin finished starting;
      // wait for the real state instead of answering with the empty skeleton.
      try { await core.start() } catch (error) {
        return reply(res, 503, { ok: false, error: String(error?.message || error) })
      }
      try {
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)) || '{}')
          if (body.action === 'savePersona') {
            await fs.writeFile(personaFile, String(body.text ?? ''))
            core.audit('settings.persona', { chars: String(body.text ?? '').length })
            return reply(res, 200, { ok: true, state: await state() })
          }
          if (body.action === 'saveStyle') {
            await fs.writeFile(styleFile, String(body.text ?? ''))
            core.audit('settings.style', { chars: String(body.text ?? '').length })
            return reply(res, 200, { ok: true, state: await state() })
          }
          if (body.action === 'readMemory') {
            const person = body.personId ? core.person(body.personId) : null
            if (!person) return reply(res, 404, { ok: false, error: '没有这个人' })
            return reply(res, 200, {
              ok: true,
              memories: { ...(person.memories || {}) },
              longMemory: String(person.longMemory || ''),
            })
          }
          if (body.action === 'saveMemory') {
            const conversation = core.state.conversations[String(body.key || '')]
            if (!conversation) return reply(res, 404, { ok: false, error: '没有这个会话' })
            if (typeof body.memory === 'string') conversation.memory = body.memory
            if (typeof body.transcript === 'string') replaceTranscript(conversation, body.transcript)
            await core.save()
            core.audit('memory.edit', { key: conversation.key, chars: String(conversation.memory || '').length })
            return reply(res, 200, { ok: true, state: await state() })
          }
          if (body.action === 'setPersonLongMemory') {
            const person = core.person(body.personId)
            if (!person) return reply(res, 404, { ok: false, error: '没有这个人' })
            person.longMemory = String(body.text ?? '')
            await core.save()
            core.audit('memory.person', { personId: person.id, chars: person.longMemory.length })
            return reply(res, 200, { ok: true, state: await state() })
          }
          if (body.action === 'setOwner') {
            const person = await core.setOwner(body.personId)
            return reply(res, 200, { ok: true, person: { id: person.id, name: person.name }, state: await state() })
          }
          if (body.action === 'linkIdentity') {
            const person = core.linkIdentity({ personId: body.personId, adapterId: body.adapterId, address: body.address })
            await core.save()
            return reply(res, 200, { ok: true, person: { id: person.id, name: person.name, identities: person.identities || [] }, state: await state() })
          }
          if (body.action === 'setEnabled') {
            const result = await core.setEnabled(body.enabled !== false)
            return reply(res, 200, { ok: true, enabled: result.enabled, state: await state() })
          }
          if (body.action === 'saveConfig') {
            const values = await core.saveSettings(body.values || {})
            return reply(res, 200, { ok: true, values, state: await state() })
          }
          if (body.action === 'setPersonModel') {
            const model = await core.setPersonModel(body.personId, body.selection || null)
            return reply(res, 200, { ok: true, model, state: await state() })
          }
          if (body.action === 'setUtility') {
            const utility = await core.setUtility(body.selection || null)
            return reply(res, 200, { ok: true, utility, state: await state() })
          }
          if (body.action === 'setAdapterEnabled') {
            const status = await core.setAdapterEnabled(body.id, body.enabled !== false)
            return reply(res, 200, { ok: true, adapter: status, state: await state() })
          }
          if (body.action === 'migrate') {
            const report = await core.migrate({ dryRun: body.dryRun !== false })
            return reply(res, 200, { ok: true, report })
          }
          return reply(res, 400, { ok: false, error: `未知动作 ${body.action}` })
        }
        return reply(res, 200, await state())
      } catch (error) {
        logger?.warn?.(`[ouk] api: ${error?.message || error}`)
        return reply(res, 500, { ok: false, error: String(error?.message || error) })
      }
    },
  })
}
