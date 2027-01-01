import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { CORE_SETTING_CATEGORIES, CORE_SETTINGS } from './settings.js'
import { pairCode as activePairCode, pairCodeExpiresAt as activePairCodeExpiresAt } from './pairing.js'
import { replaceTranscript } from './history.js'
import { memoryItems, setMemoryItems } from './memory-ops.js'
import { GLOBAL_KNOWLEDGE_ID, knowledgeItems, knowledgePerson, saveKnowledgePerson } from './knowledge.js'
import { commandPrefixesFor } from './commands.js'
import { validatePersonTags } from './tags.js'
import { addTrashEntry, discardTrashEntry, listTrash, restoreTrashEntry } from './trash.js'

const API_PATH = '/dsh-ouk/api'
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SKILL_NAME = 'ouk-adapter-dev'

function skillTarget(core) {
  return path.join(path.dirname(core.root), 'skills', SKILL_NAME, 'SKILL.md')
}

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

const CONTENT_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.bmp': 'image/bmp',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
  '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.json': 'application/json', '.zip': 'application/zip',
}

function contentTypeOf(name) {
  return CONTENT_TYPES[path.extname(String(name)).toLowerCase()] || 'application/octet-stream'
}

function attachmentKind(name, viewType) {
  const type = String(viewType || '').toLowerCase()
  const ext = path.extname(String(name || '')).toLowerCase()
  if (type === 'image' || ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'].includes(ext)) return 'image'
  if (type === 'video' || ['.mp4', '.webm', '.mov', '.mkv'].includes(ext)) return 'video'
  if (type === 'audio' || type === 'voice' || ['.mp3', '.ogg', '.wav', '.m4a'].includes(ext)) return 'audio'
  return 'file'
}

const MEMORY_TEXT_MAX = 2000
const HISTORY_TEXT_MAX = 20000
const LONG_MEMORY_MAX = 20000
const TRIGGER_MAX = 8
const TRIGGER_CHARS_MAX = 32

function parseTriggers(value) {
  if (!Array.isArray(value)) return { error: '触发词必须是列表' }
  const out = []
  for (const raw of value) {
    const word = String(raw ?? '').trim()
    if (!word) return { error: '触发词不能为空' }
    if (word.length > TRIGGER_CHARS_MAX) return { error: `单个触发词不能超过 ${TRIGGER_CHARS_MAX} 字` }
    if (!out.includes(word)) out.push(word)
  }
  if (out.length > TRIGGER_MAX) return { error: `触发词最多 ${TRIGGER_MAX} 个` }
  return { value: out }
}

function parseMemoryDraft(body, existing) {
  const text = String(body.text ?? '').trim()
  if (!text) return { error: '内容不能为空' }
  if (text.length > MEMORY_TEXT_MAX) return { error: `内容不能超过 ${MEMORY_TEXT_MAX} 字` }
  const parseInteger = (value) => {
    if (typeof value === 'string') return value.trim() === '' ? NaN : Number(value)
    if (typeof value !== 'number') return NaN
    return value
  }
  const fallbackLevel = Number.isInteger(existing?.level) ? Math.max(1, Math.min(3, existing.level)) : 1
  const fallbackWeight = Number.isFinite(existing?.weight) ? Math.max(0, Math.min(1000, Math.round(existing.weight))) : 100
  const level = body.level === undefined ? fallbackLevel : parseInteger(body.level)
  if (!Number.isInteger(level) || level < 1 || level > 3) return { error: '等级只能是 1、2、3 中的一个整数' }
  const weight = body.weight === undefined ? fallbackWeight : parseInteger(body.weight)
  if (!Number.isInteger(weight) || weight < 0 || weight > 1000) return { error: '权重必须是 0 到 1000 之间的整数' }
  let triggers = Array.isArray(existing?.triggers) ? existing.triggers : []
  if (body.triggers !== undefined) {
    const parsed = parseTriggers(body.triggers)
    if (parsed.error) return { error: parsed.error }
    triggers = parsed.value
  }
  return { value: { text, level, weight, triggers } }
}

function memoryPerson(core, id) {
  return String(id || '') === GLOBAL_KNOWLEDGE_ID ? knowledgePerson(core.state) : (id ? core.person(id) : null)
}

function commitMemoryPerson(core, person) {
  if (person?.kind === 'global') saveKnowledgePerson(core.state, person)
}

function memoryConversations(core, person) {
  if (person?.kind === 'global') return []
  return Object.values(core.state.conversations || {})
    .filter((conversation) => conversation.personId === person.id || conversation.address === person.address)
    .sort((a, b) => (b.lastIncomingAt || b.createdAt || 0) - (a.lastIncomingAt || a.createdAt || 0))
}

function historyCount(core, person) {
  return memoryConversations(core, person).reduce((sum, conversation) => sum + (conversation.history || []).length, 0)
}

function historySource(conversation, person) {
  const ownId = String(person.id)
  const raw = conversation?.sourceUser
  const id = String(typeof raw === 'string' ? raw : raw?.id || ownId)
  if (id === ownId) return { id, name: String(person.name || raw?.name || ownId) }
  const merged = (Array.isArray(person.mergedUsers) ? person.mergedUsers : [])
    .find((item) => String(item?.id || '') === id)
  return { id, name: String(raw?.name || merged?.name || id) }
}

function latestFriendName(conversation) {
  const history = Array.isArray(conversation?.history) ? conversation.history : []
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const item = history[index]
    if (item?.role !== 'me' && item?.name) return String(item.name).trim()
  }
  return ''
}

function conversationSourceMap(person, conversations) {
  const ownId = String(person.id)
  const ownName = String(person.name || ownId)
  if (person.kind === 'group') {
    return new Map(conversations.map((conversation) => [conversation.key, { id: ownId, name: ownName }]))
  }
  // Older merges had no provenance: keep each transcript separate and name it by its latest sender.
  const split = conversations.filter((conversation) => !conversation.sourceUser?.id).length > 1
  const usedNames = new Map()
  const map = new Map()
  for (const conversation of conversations) {
    if (conversation.sourceUser?.id) {
      map.set(conversation.key, historySource(conversation, person))
      continue
    }
    if (!split) {
      map.set(conversation.key, { id: ownId, name: ownName })
      continue
    }
    const base = latestFriendName(conversation) || String(conversation.name || '').trim() || ownName
    const count = (usedNames.get(base) || 0) + 1
    usedNames.set(base, count)
    map.set(conversation.key, {
      id: `${ownId}::${conversation.key}`,
      name: count > 1 ? `${base} (${count})` : base,
    })
  }
  return map
}

function historySources(core, person, conversations = memoryConversations(core, person)) {
  const sourceMap = conversationSourceMap(person, conversations)
  const grouped = new Map()
  for (const conversation of conversations) {
    const source = sourceMap.get(conversation.key) || historySource(conversation, person)
    let item = grouped.get(source.id)
    if (!item) {
      item = { id: source.id, name: source.name, count: 0 }
      grouped.set(source.id, item)
    }
    item.count += (conversation.history || []).length
  }
  const order = [String(person.id), ...(Array.isArray(person.mergedUsers) ? person.mergedUsers.map((item) => String(item?.id || '')) : [])]
  return [...grouped.values()].filter((item) => item.count > 0).sort((a, b) => {
    const ai = order.indexOf(a.id)
    const bi = order.indexOf(b.id)
    return (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) - (bi < 0 ? Number.MAX_SAFE_INTEGER : bi)
  })
}

function mergedUsersOf(core, person) {
  if (person.kind === 'group') return []
  const explicit = (Array.isArray(person.mergedUsers) ? person.mergedUsers : [])
    .map((item) => ({ id: String(item?.id || ''), name: String(item?.name || item?.id || '') }))
    .filter((item) => item.id)
  const seenIds = new Set(explicit.map((item) => item.id))
  const ownId = String(person.id)
  const ownName = String(person.name || ownId)
  const result = explicit.slice()
  const conversations = memoryConversations(core, person)
  const sourceMap = conversationSourceMap(person, conversations)
  for (const conversation of conversations) {
    const source = sourceMap.get(conversation.key)
    if (!source || source.id === ownId || seenIds.has(source.id)) continue
    seenIds.add(source.id)
    if (source.name === ownName) continue
    result.push({ id: source.id, name: source.name })
  }
  return result
}

function historyConversation(core, person, conversationKey) {
  const conversations = memoryConversations(core, person)
  const key = conversationKey === undefined || conversationKey === null ? '' : String(conversationKey)
  if (key) return conversations.find((conversation) => conversation.key === key) || null
  return conversations[0] || null
}

/**
 * The settings page talks to the core through this one route. It is the only
 * place the browser half can read files or write prompts; everything it returns
 * is derived from core state, never from a transport.
 */
export function registerCoreApi({ ctx, core, webServer, logger }) {
  if (!webServer || typeof webServer.register !== 'function') return null
  const personaFile = path.join(core.root, 'prompts', 'persona.md')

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
    pairCode: activePairCode(core),
    pairCodeExpiresAt: activePairCodeExpiresAt(core),
    evolve: core.selfEvolver?.status?.() || {
      enabled: core.setting?.('selfEvolve') !== false,
      skills: core.setting?.('evolveSkills') === true,
      nudge: core.setting?.('evolveNudge') !== false,
      dailyCalls: Number(core.setting?.('evolveDailyCalls')) || 100,
      callsToday: 0,
      rules: [],
      drafts: [],
      people: [],
    },
    adapters: (() => {
      const listed = [...core.adapters.values()].map((record) => ({
        id: record.id,
        // The switch shows the real state: kernel off or adapter off both mean
        // "this transport is not running", even though the preference survives.
        enabled: core.enabled && core.isAdapterEnabled(record.id),
        state: record.state,
        addr: record.adapter.addr || null,
        invite: record.adapter.invite || null,
        dataDir: record.adapter.dataDir || null,
        capabilities: record.capabilities,
        commandPrefixes: commandPrefixesFor(core, record.id),
      }))
      // A transport that registered a factory but is not running (kernel off,
      // adapter switched off) must still be visible on the adapters page.
      for (const id of core.adapterFactories.keys()) {
        if (listed.some((item) => item.id === id)) continue
        const wanted = core.enabled && core.isAdapterEnabled(id)
        listed.push({
          id,
          enabled: wanted,
          state: wanted ? 'registered' : 'disabled',
          addr: null, invite: null, dataDir: null,
          capabilities: { ...core.capabilities(id) },
          // The factory has not produced an adapter instance yet, so there is
          // nobody to ask for the prefixes until this transport starts once.
          commandPrefixes: null,
        })
      }
      return listed
    })(),
    people: Object.values(core.state.people).filter((person) => person.kind !== 'group').map((person) => ({
      id: person.id,
      name: person.name,
      isOwner: Boolean(person.isOwner),
      identities: person.identities || [],
      mergedUsers: mergedUsersOf(core, person),
      tags: Array.isArray(person.tags) ? person.tags : [],
      // Bodies are not shipped with the status payload: only the counts, so
      // each section can say how much there is before it is expanded.
      memoryCount: memoryItems(person).length,
      longMemoryChars: String(person.longMemory || '').length,
      historyCount: historyCount(core, person),
    })),
    groups: Object.values(core.state.people).filter((person) => person.kind === 'group').map((group) => ({
      id: group.id,
      name: group.name || group.id,
      kind: 'group',
      members: Array.isArray(group.members) ? group.members.length : 0,
      mergedUsers: [],
      memoryCount: memoryItems(group).length,
      longMemoryChars: String(group.longMemory || '').length,
      historyCount: historyCount(core, group),
    })),
    knowledgeCount: knowledgeItems(core.state).length,
    defaults: { model: core.defaultSelection(), utility: core.utilitySelection(), prefilter: core.prefilterSelection() },
    agentPreset: core.setting('agentPreset') || '',
    utilityPreset: core.setting('utilityPreset') || '',
    prefilterPreset: core.setting('prefilterPreset') || '',
    agentPresets: await (core.agentPresetChoices?.() || Promise.resolve({ available: false, options: [] })),
    catalog: await core.modelCatalog(),
    conversations: Object.values(core.state.conversations).map((conversation) => ({
      sessionId: conversation.sessionId || null,
      personName: core.person?.(conversation.personId)?.name || '',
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
    schedules: (core.state.schedules || [])
      .slice()
      // Same ordering the page uses: whatever is closest to now comes first,
      // so "in twenty minutes" sits above "tomorrow".
      .sort((a, b) => Math.abs(Number(a.at) - Date.now()) - Math.abs(Number(b.at) - Date.now()))
      .map((entry) => {
        const conversation = core.state.conversations?.[entry.conversationKey] || null
        const person = conversation ? core.person?.(conversation.personId) : null
        return {
          id: entry.id,
          at: Number(entry.at) || 0,
          everySeconds: Number(entry.everySeconds) || 0,
          text: String(entry.text || ''),
          note: String(entry.note || ''),
          conversationKey: entry.conversationKey,
          chatName: conversation?.name || entry.chatId || '',
          personName: person?.name || '',
          adapterId: entry.adapterId,
        }
      }),
    trash: listTrash(core),
    config: core.settings.all(),
    settings: CORE_SETTINGS,
    permissionOptions: core.permissionOptions?.() || [],
    settingCategories: CORE_SETTING_CATEGORIES,
    prompts: {
      persona: await fsp.readFile(personaFile, 'utf8').catch(() => ''),
      limits: await fsp.readFile(path.join(core.root, 'prompts', 'limits.md'), 'utf8').catch(() => ''),
    },
    personaEnglish: core.translator?.status?.() || null,
    skill: (() => {
      const target = skillTarget(core)
      return { installed: fs.existsSync(target), path: target }
    })(),
    paths: {
      root: core.root,
      persona: personaFile,
      limits: path.join(core.root, 'prompts', 'limits.md'),
      state: core.stateFile,
    },
  })

  // Attachments live in the person's workspace inbox; this is the only way the
  // settings page can read them, and it never leaves that directory.
  const fileHandler = async (req, res) => {
    if (forbidden(ctx, req)) return reply(res, 403, { ok: false, error: 'forbidden' })
    const url = new URL(String(req.url || ''), 'http://local')
    const personId = String(url.searchParams.get('personId') || '')
    const name = path.basename(String(url.searchParams.get('name') || ''))
    const person = personId ? core.person(personId) : null
    if (!person || !name) return reply(res, 404, { ok: false, error: '没有这个文件' })
    const file = path.join(core.personDir(person.id), 'workspace', 'inbox', name)
    if (!file.startsWith(path.join(core.personDir(person.id), 'workspace', 'inbox'))) return reply(res, 403, { ok: false, error: 'forbidden' })
    let stat = null
    try { stat = fs.statSync(file) } catch { return reply(res, 404, { ok: false, error: '没有这个文件' }) }
    const type = contentTypeOf(name)
    const download = url.searchParams.get('download') === '1'
    res.statusCode = 200
    res.setHeader('Content-Type', type)
    res.setHeader('Cache-Control', 'private, max-age=60')
    res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`)
    res.setHeader('Accept-Ranges', 'bytes')
    const range = String(req.headers?.range || '')
    const match = /bytes=(\d*)-(\d*)/.exec(range)
    if (match) {
      const start = match[1] ? Number(match[1]) : 0
      const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1
      if (start >= stat.size) { res.statusCode = 416; res.setHeader('Content-Range', `bytes */${stat.size}`); res.end(); return undefined }
      res.statusCode = 206
      res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`)
      res.setHeader('Content-Length', String(end - start + 1))
      if (typeof res.once !== 'function') {
        res.end(await fsp.readFile(file).then((buffer) => buffer.subarray(start, end + 1)))
        return undefined
      }
      fs.createReadStream(file, { start, end }).pipe(res)
      return undefined
    }
    res.setHeader('Content-Length', String(stat.size))
    if (typeof res.once !== 'function') {
      res.end(await fsp.readFile(file))
      return undefined
    }
    fs.createReadStream(file).pipe(res)
    return undefined
  }
  const disposeFile = webServer.register({ kind: 'exact', path: '/dsh-ouk/api/file', handler: fileHandler })

  let disposeApi
  try {
    disposeApi = webServer.register({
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
            await core.writePrompt('persona', String(body.text ?? ''))
            core.audit('settings.persona', { chars: String(body.text ?? '').length })
            core.translator?.kick?.()
            return reply(res, 200, { ok: true, state: await state() })
          }
          if (body.action === 'saveLimits') {
            await core.writePrompt('limits', String(body.text ?? ''))
            core.audit('settings.limits', { chars: String(body.text ?? '').length })
            core.translator?.kick?.()
            return reply(res, 200, { ok: true, state: await state() })
          }
          if (body.action === 'translatePrompts') {
            const started = core.translator?.kick?.({ force: Boolean(body.force) }) || false
            return reply(res, 200, { ok: true, started, personaEnglish: core.translator?.status?.() || null })
          }
          if (body.action === 'installSkill') {
            const source = path.join(PACKAGE_ROOT, 'skills', SKILL_NAME, 'SKILL.md')
            if (!fs.existsSync(source)) return reply(res, 404, { ok: false, error: '插件里找不到 skill 文件' })
            const target = skillTarget(core)
            try {
              await fsp.mkdir(path.dirname(target), { recursive: true })
              await fsp.copyFile(source, target)
            } catch (error) {
              return reply(res, 500, { ok: false, error: `安装 skill 失败：${error?.message || error}` })
            }
            core.audit('skill.install', { path: target })
            return reply(res, 200, { ok: true, path: target, state: await state() })
          }
          if (body.action === 'readMemory') {
            const person = memoryPerson(core, body.personId)
            if (!person) return reply(res, 404, { ok: false, error: '没有这个人' })
            const section = String(body.section || 'all')
            const offset = Math.max(0, Number(body.offset) || 0)
            const limit = Math.min(50, Math.max(1, Number(body.limit) || 8))
            if (section === 'stats') {
              const conversations = memoryConversations(core, person)
              return reply(res, 200, {
                ok: true,
                items: memoryItems(person).length,
                longMemoryChars: String(person.longMemory || '').length,
                history: conversations.reduce((sum, conversation) => sum + (conversation.history || []).length, 0),
                conversationKey: conversations[0]?.key || null,
              })
            }
            if (section === 'items') {
              const items = memoryItems(person)
              return reply(res, 200, { ok: true, total: items.length, offset, items: items.slice(offset, offset + limit) })
            }
            if (section === 'long') {
              return reply(res, 200, { ok: true, longMemory: String(person.longMemory || '') })
            }
            if (section === 'history') {
              const conversations = memoryConversations(core, person)
              const sources = historySources(core, person, conversations)
              const sourceMap = conversationSourceMap(person, conversations)
              const sourceId = body.sourceId === undefined || body.sourceId === null ? null : String(body.sourceId)
              const selected = sourceId === null
                ? conversations
                : conversations.filter((conversation) => (sourceMap.get(conversation.key) || historySource(conversation, person)).id === sourceId)
              const rows = []
              for (const conversation of selected) {
                const source = sourceMap.get(conversation.key) || historySource(conversation, person)
                for (const entry of [...(conversation.history || [])].reverse()) {
                  rows.push({ conversation, entry, source })
                }
              }
              rows.sort((a, b) => (Number(b.entry.ts) || 0) - (Number(a.entry.ts) || 0))
              return reply(res, 200, {
                ok: true,
                conversationKey: selected.length === 1 ? selected[0].key : null,
                sources,
                total: rows.length,
                offset,
                items: rows.slice(offset, offset + limit).map(({ conversation, entry, source }) => ({
                  seq: entry.seq ?? null,
                  conversationKey: conversation.key,
                  sourceId: source.id,
                  sourceName: source.name,
                  role: entry.role,
                  name: String(entry.name || core.person?.(entry.personId)?.name || ''),
                  personId: entry.personId || null,
                  isBot: entry.isBot === true,
                  text: String(entry.text || ''),
                  ts: entry.ts || 0,
                  sticker: Boolean(entry.sticker),
                  viewType: entry.viewType || null,
                  quote: entry.quote && (entry.quote.text || entry.quote.author)
                    ? { text: String(entry.quote.text || ''), author: String(entry.quote.author || '') }
                    : null,
                  attachments: (entry.attachments || []).map((file) => ({
                    name: String(file?.name || path.basename(String(file?.path || 'file'))),
                    size: Number(file?.size) || 0,
                    kind: attachmentKind(file?.name, entry.viewType),
                    // Downloads expire with the transport's cache: say so in the
                    // UI instead of handing out a link that 404s.
                    exists: fs.existsSync(path.join(core.personDir(person.id), 'workspace', 'inbox', String(file?.name || path.basename(String(file?.path || 'file'))))),
                    url: `/dsh-ouk/api/file?personId=${encodeURIComponent(person.id)}&name=${encodeURIComponent(String(file?.name || path.basename(String(file?.path || 'file'))))}`,
                  })),
                })),
              })
            }
            return reply(res, 200, {
              ok: true,
              total: memoryItems(person).length,
              longMemory: String(person.longMemory || ''),
            })
          }
          if (body.action === 'saveMemoryItem') {
            const person = memoryPerson(core, body.personId)
            if (!person) return reply(res, 404, { ok: false, error: '没有这个人' })
            const items = memoryItems(person)
            const item = items.find((entry) => entry.id === body.id) || null
            if (body.id && !item) return reply(res, 404, { ok: false, error: '没有这条记忆' })
            const parsed = parseMemoryDraft(body, item)
            if (parsed.error) return reply(res, 400, { ok: false, error: parsed.error })
            const target = item || { id: `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, created: Date.now(), uses: 0 }
            target.text = parsed.value.text
            target.level = parsed.value.level
            target.weight = parsed.value.weight
            target.triggers = parsed.value.triggers
            if (!item) {
              items.push(target)
              // `memoryItems` hands back a fresh array when the person has none
              // yet, so write the container back explicitly.
              setMemoryItems(person, items)
            }
            person.memoryVersion = (Number(person.memoryVersion) || 0) + 1
            commitMemoryPerson(core, person)
            await core.save()
            core.audit('memory.item_save', { personId: person.id, id: target.id })
            return reply(res, 200, { ok: true, item: { ...target } })
          }
          if (body.action === 'deleteMemoryItem') {
            const person = memoryPerson(core, body.personId)
            if (!person) return reply(res, 404, { ok: false, error: '没有这个人' })
            const before = memoryItems(person)
            const item = before.find((entry) => entry.id === body.id)
            if (!item) return reply(res, 404, { ok: false, error: '没有这条记忆' })
            const after = before.filter((entry) => entry.id !== body.id)
            setMemoryItems(person, after)
            person.memoryVersion = (Number(person.memoryVersion) || 0) + 1
            commitMemoryPerson(core, person)
            await addTrashEntry(core, {
              kind: 'memoryItem',
              label: `${person.name || person.id} · ${String(item.text || '').slice(0, 60)}`,
              payload: { personId: person.id, item },
            })
            await core.save()
            core.audit('memory.item_delete', { personId: person.id, id: body.id })
            return reply(res, 200, { ok: true })
          }
          if (body.action === 'editHistoryEntry') {
            const person = core.person(body.personId)
            if (!person) return reply(res, 404, { ok: false, error: '没有这个人' })
            const conversation = historyConversation(core, person, body.conversationKey)
            if (!conversation) return reply(res, 404, { ok: false, error: body.conversationKey ? '没有这个原文会话' : '这个人还没有会话' })
            const entry = (conversation.history || []).find((row) => row.seq === body.seq || row.id === body.seq)
            if (!entry) return reply(res, 404, { ok: false, error: '没有这条原文' })
            const text = String(body.text ?? '').trim()
            if (!text) return reply(res, 400, { ok: false, error: '内容不能为空' })
            if (text.length > HISTORY_TEXT_MAX) return reply(res, 400, { ok: false, error: `内容不能超过 ${HISTORY_TEXT_MAX} 字` })
            entry.text = text
            await core.save()
            core.audit('memory.history_edit', { key: conversation.key, seq: entry.seq })
            return reply(res, 200, { ok: true })
          }
          if (body.action === 'deleteHistoryEntry') {
            const person = core.person(body.personId)
            if (!person) return reply(res, 404, { ok: false, error: '没有这个人' })
            const conversation = historyConversation(core, person, body.conversationKey)
            if (!conversation) return reply(res, 404, { ok: false, error: body.conversationKey ? '没有这个原文会话' : '这个人还没有会话' })
            const index = (conversation.history || []).findIndex((row) => row.seq === body.seq || row.id === body.seq)
            if (index < 0) return reply(res, 404, { ok: false, error: '没有这条原文' })
            const [entry] = conversation.history.splice(index, 1)
            await addTrashEntry(core, {
              kind: 'historyEntry',
              label: `${person.name || person.id} · ${String(entry.text || '').slice(0, 60)}`,
              payload: { conversationKey: conversation.key, entry, index },
            })
            await core.save()
            core.audit('memory.history_delete', { key: conversation.key, seq: body.seq })
            return reply(res, 200, { ok: true })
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
            if (typeof body.text !== 'string') return reply(res, 400, { ok: false, error: '记忆内容必须是文本' })
            if (body.text.length > LONG_MEMORY_MAX) return reply(res, 400, { ok: false, error: `长期记忆不能超过 ${LONG_MEMORY_MAX} 字` })
            person.longMemory = body.text
            person.memoryVersion = (Number(person.memoryVersion) || 0) + 1
            await core.save()
            core.audit('memory.person', { personId: person.id, chars: person.longMemory.length })
            return reply(res, 200, { ok: true, state: await state() })
          }
          if (body.action === 'savePersonTags') {
            const person = core.person(body.personId)
            if (!person) return reply(res, 404, { ok: false, error: '没有这个人' })
            if (person.kind === 'group' || person.kind === 'global') return reply(res, 400, { ok: false, error: '只有用户可以设置标签' })
            const checked = validatePersonTags(body.tags)
            if (!checked.ok) return reply(res, 400, { ok: false, error: checked.error })
            person.tags = checked.tags
            person.memoryVersion = (Number(person.memoryVersion) || 0) + 1
            await core.save()
            core.audit('memory.tags', { personId: person.id, tags: checked.tags })
            return reply(res, 200, { ok: true, tags: checked.tags })
          }
          if (body.action === 'deletePerson') {
            if (body.confirm !== true) return reply(res, 400, { ok: false, error: '删除用户需要二次确认' })
            const scope = body.scope === 'adapter' ? 'adapter' : body.scope === 'all' ? 'all' : ''
            if (!scope) return reply(res, 400, { ok: false, error: '删除范围只能是 adapter 或 all' })
            const person = core.person(body.personId)
            if (!person) return reply(res, 404, { ok: false, error: '没有这个用户' })
            let result
            try {
              result = await core.deletePerson({
                personId: person.id,
                scope,
                confirm: true,
                memberId: body.memberId ? String(body.memberId) : null,
                mergeScope: body.mergeScope === 'group' ? 'group' : '',
              })
            } catch (error) {
              return reply(res, 400, { ok: false, error: String(error?.message || error) })
            }
            return reply(res, 200, { ok: true, result, state: await state() })
          }
          if (body.action === 'setOwner') {
            const person = await core.setOwner(body.personId)
            return reply(res, 200, { ok: true, person: { id: person.id, name: person.name }, state: await state() })
          }
          if (body.action === 'mergePeople') {
            const fromId = String(body.fromId || '').trim()
            const toId = String(body.toId || '').trim()
            if (!fromId || !toId) return reply(res, 400, { ok: false, error: '需要源用户 id 和目标用户 id' })
            let person
            try {
              person = await core.mergePeople({ fromId, toId })
            } catch (error) {
              return reply(res, 400, { ok: false, error: String(error?.message || error) })
            }
            return reply(res, 200, { ok: true, person: { id: person.id, name: person.name }, state: await state() })
          }
          if (body.action === 'splitPeople') {
            const personId = String(body.personId || '').trim()
            const raw = Array.isArray(body.fromIds) ? body.fromIds : [body.fromId]
            const fromIds = raw.map((id) => String(id || '').trim()).filter(Boolean)
            if (!personId || !fromIds.length) return reply(res, 400, { ok: false, error: '需要用户 id 和要分离的用户' })
            let result
            try {
              result = await core.splitPeople({ personId, fromIds })
            } catch (error) {
              return reply(res, 400, { ok: false, error: String(error?.message || error) })
            }
            return reply(res, 200, { ok: true, separated: result.separated, state: await state() })
          }
          if (body.action === 'restoreTrash') {
            const id = String(body.id || '').trim()
            if (!id) return reply(res, 400, { ok: false, error: '需要回收站记录 id' })
            try {
              await restoreTrashEntry(core, id)
            } catch (error) {
              return reply(res, 400, { ok: false, error: String(error?.message || error) })
            }
            return reply(res, 200, { ok: true, state: await state() })
          }
          if (body.action === 'purgeTrash') {
            const id = String(body.id || '').trim()
            if (!id) return reply(res, 400, { ok: false, error: '需要回收站记录 id' })
            const removed = await discardTrashEntry(core, id)
            if (!removed) return reply(res, 404, { ok: false, error: '回收站里没有这条记录' })
            return reply(res, 200, { ok: true, state: await state() })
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
          if (body.action === 'saveSchedule') {
            const book = core.schedules
            if (!book) return reply(res, 503, { ok: false, error: '日程服务没启动' })
            const id = String(body.id || '')
            const rawKey = String(body.conversationKey ?? '').trim()
            const conversation = rawKey ? core.state.conversations?.[rawKey] || null : null
            if (!conversation) return reply(res, 400, { ok: false, error: '先选中要给哪个会话' })
            const at = body.at === undefined || body.at === null ? '' : String(body.at).trim()
            if (!id && !at) return reply(res, 400, { ok: false, error: '选一个时间' })
            const patch = {
              text: String(body.text ?? ''),
              everySeconds: body.everySeconds === null || body.everySeconds === undefined || body.everySeconds === '' ? null : Number(body.everySeconds),
              conversationKey: conversation.key,
              adapterId: conversation.adapterId,
              chatId: conversation.chatId,
            }
            if (at) patch.at = at
            try {
              if (id) {
                const updated = book.update(id, patch)
                if (!updated) return reply(res, 404, { ok: false, error: '没有这条日程' })
              } else {
                book.add({ ...patch, at: patch.at })
              }
            } catch (error) {
              const message = String(error?.message || error)
              const friendly = message.includes('passed') ? '这个时间已经过去了'
                : message.includes('empty text') ? '内容不能为空'
                  : message.includes('text too long') ? '内容不能超过 1000 字'
                    : message.includes('bad time') ? '时间格式看不懂'
                      : message.includes('bad repeat') ? '重复间隔必须是 1 分钟以上的整数分钟'
                        : message.includes('no target') ? '先选中要给哪个会话'
                          : message
              return reply(res, 400, { ok: false, error: friendly })
            }
            return reply(res, 200, { ok: true, state: await state() })
          }
          if (body.action === 'cancelSchedule') {
            const id = String(body.id || '')
            const book = core.schedules || null
            const removed = book?.cancel ? book.cancel(id) : null
            if (!removed) return reply(res, 404, { ok: false, error: '没有这个日程' })
            const conversation = core.state.conversations?.[removed.conversationKey] || null
            const schedulePerson = conversation ? core.person?.(conversation.personId) : null
            await addTrashEntry(core, {
              kind: 'schedule',
              label: `${schedulePerson?.name || conversation?.name || '日程'} · ${String(removed.text || '').slice(0, 60)}`,
              payload: { entry: removed },
            })
            await core.save()
            return reply(res, 200, { ok: true, state: await state() })
          }
          if (body.action === 'setUtility') {
            const utility = await core.setUtility(body.selection || null)
            return reply(res, 200, { ok: true, utility, state: await state() })
          }
          if (body.action === 'setPrefilter') {
            const prefilter = await core.setPrefilter(body.selection || null)
            return reply(res, 200, { ok: true, prefilter, state: await state() })
          }
          if (body.action === 'setAdapterEnabled') {
            const status = await core.setAdapterEnabled(body.id, body.enabled !== false)
            return reply(res, 200, { ok: true, adapter: status, state: await state() })
          }
          if (body.action === 'tidySessions') {
            const result = await (core.tidySessions?.({ stopActivity: true }) || Promise.resolve({ archived: 0, kept: 0 }))
            core.audit?.('sessions.tidy_manual', result)
            return reply(res, 200, { ok: true, result, state: await state() })
          }
          if (body.action === 'clearCache' || body.action === 'confirmClearCache' || body.action === 'cancelClearCache') {
            if (typeof core.clearCache !== 'function') return reply(res, 503, { ok: false, error: '内核还没有提供清理缓存功能' })
            const personId = String(body.personId || '').trim()
            if (!personId) return reply(res, 400, { ok: false, error: '先选一个人' })
            const options = { personId }
            if (body.action === 'confirmClearCache') options.confirm = true
            else if (body.action === 'cancelClearCache') options.cancel = true
            const result = await core.clearCache(options)
            return reply(res, 200, { ok: true, result })
          }
          if (body.action === 'archiveUngrouped') {
            const result = await (core.archiveUngrouped?.() || Promise.resolve({ archived: 0 }))
            return reply(res, 200, { ok: true, result, state: await state() })
          }
          if (body.action === 'migrate') {
            const report = await core.migrate({ dryRun: body.dryRun !== false })
            return reply(res, 200, { ok: true, report })
          }
          if (body.action === 'readEvolve') {
            if (!core.selfEvolver?.status) return reply(res, 503, { ok: false, error: '自我进化服务没启动' })
            return reply(res, 200, { ok: true, evolve: core.selfEvolver.status() })
          }
          if (body.action === 'runEvolve') {
            if (!core.selfEvolver) return reply(res, 503, { ok: false, error: '自我进化服务没启动' })
            const force = body.force !== false
            const personId = body.personId ? String(body.personId) : null
            let result
            if (body.kind === 'consolidate') {
              result = await core.selfEvolver.consolidate({ personId: personId || null, force })
            } else {
              if (!personId) return reply(res, 400, { ok: false, error: '先选一个人' })
              result = await core.selfEvolver.reflectNow({ personId, force })
            }
            return reply(res, 200, { ok: true, result, state: await state() })
          }
          if (body.action === 'promoteSkill') {
            if (!core.selfEvolver?.promoteSkill) return reply(res, 503, { ok: false, error: '自我进化服务没启动' })
            const result = await core.selfEvolver.promoteSkill({ id: String(body.id || '') })
            if (!result.ok) return reply(res, 400, { ok: false, error: result.error })
            return reply(res, 200, { ok: true, result, state: await state() })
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
  } catch (error) {
    disposeFile?.()
    throw error
  }
  return () => {
    disposeApi?.()
    disposeFile?.()
  }
}
