import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { migrateLegacy } from './migrate.js'
import { seedSettingsFromLegacy } from './legacy-settings.js'
import { Outbound } from './outbound.js'
import { mountAdapterTools, unmountAdapterTools } from './adapter-tools.js'
import { CORE_SETTINGS, SettingsFile } from './settings.js'
import { permissionOptionsFromCatalog } from './permissions.js'
import { PromptFiles, DEFAULT_PROMPT_DIR } from './prompts.js'
import { createTranslator } from './prompt-translate.js'
import { presetDisplayName, presetPersonaPrompt } from './preset-prompt.js'
import { serviceOf } from './agent-bridge.js'
import { ensureKnowledge } from './knowledge.js'
import { ensureStickers } from './stickers.js'
import { decodeFaceTags } from './face-text.js'
import { normalizeMentionText } from './mentions.js'
import { MAX_PERSON_TAGS, validatePersonTags } from './tags.js'
import { skillReadRoots } from './skill-roots.js'
import { addTrashEntry, buildPersonTrashPayload, purgeExpiredTrash } from './trash.js'

/** @typedef {{ files?: boolean, typing?: boolean, readReceipts?: boolean, groups?: boolean, contacts?: boolean, relay?: boolean, reactions?: boolean }} Capabilities */

const STATE_VERSION = 3
const SEEN_LIMIT = 2000

/** A fresh install starts with an empty style file the owner can fill in. */
const DEFAULT_PERSONA = `# 人设

（在这里写性格、说话方式、边界；保存后下一条消息就用它。内核只规定：你说的每一行都会原样发出去。）
`

const DEFAULT_CAPABILITIES = Object.freeze({
  files: false,
  mentions: false,
  typing: false,
  readReceipts: false,
  groups: false,
  contacts: false,
  relay: false,
  reactions: false,
})

function home() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function nowIso() {
  return new Date().toISOString()
}

/** Fingerprints arrive spaced ("AB CD") or plain; compare one canonical form. */
function canonicalFingerprint(value) {
  return String(value || '').toUpperCase().replace(/[^0-9A-F]/g, '')
}

/** A group chat is a long-lived entity of its own, keyed by adapter + chat id. */
function groupKey(adapterId, chatId) {
  return `${adapterId}:${String(chatId)}`
}

function groupIdFor(adapterId, chatId) {
  const digest = createHash('sha1').update(groupKey(adapterId, chatId)).digest('hex').slice(0, 12)
  return `g-${adapterId}-${digest}`
}

function normalizePersonMemory(person) {
  person.memory ||= ''
  person.memories ||= {}
  person.longMemory ||= ''
  if (!Array.isArray(person.lessons)) person.lessons = []
  const checkedTags = validatePersonTags(person.tags)
  person.tags = checkedTags.ok ? checkedTags.tags : []
  person.memoryVersion = Number(person.memoryVersion) || 0
  return person
}

function deletePersonSummary(result) {
  const name = result.name || result.personId
  if (result.kind === 'group') {
    const extras = []
    if (result.kernel.conversations) extras.push(`会话 ${result.kernel.conversations} 个`)
    if (result.kernel.schedules) extras.push(`日程 ${result.kernel.schedules} 条`)
    if (!result.kernel.dirDeleted) extras.push('群目录未能清理')
    return `群聊「${name}」已删除${extras.length ? `（${extras.join('，')}）` : ''}`
  }
  const parts = []
  if (result.kernel.deleted) {
    const extras = []
    if (result.kernel.conversations) extras.push(`会话 ${result.kernel.conversations} 个`)
    if (result.kernel.schedules) extras.push(`日程 ${result.kernel.schedules} 条`)
    if (result.kernel.groupMembers) extras.push(`群成员 ${result.kernel.groupMembers} 处`)
    if (result.kernel.drafts) extras.push(`技能草稿 ${result.kernel.drafts} 个`)
    if (result.kernel.ownerCleared) extras.push('主人绑定已解除')
    parts.push(`内核用户「${name}」已删除${extras.length ? `（${extras.join('，')}）` : ''}`)
  } else {
    parts.push(`内核用户「${name}」保留`)
  }
  for (const report of result.adapters) {
    const base = report.adapterId
    if (report.status === 'deleted') {
      parts.push(`${base} 已删除联系人${report.deleted ? ` ${report.deleted} 个` : ''}`)
    } else if (report.status === 'partial') {
      parts.push(`${base} 已删除 ${report.deleted} 个联系人，${report.missing} 个未找到`)
    } else if (report.status === 'unsupported') {
      parts.push(`${base} 不支持删除用户`)
    } else if (report.status === 'unavailable') {
      parts.push(`${base} 当前没有运行，未通知到`)
    } else if (report.status === 'failed') {
      parts.push(`${base} 删除失败：${report.error || '未知错误'}`)
    } else {
      parts.push(`${base} 未找到对应联系人`)
    }
  }
  if (!result.adapters.length) parts.push('没有绑定适配器地址')
  if (result.kernel.deleted && !result.kernel.dirDeleted) parts.push('人员目录未能清理')
  return parts.join('；')
}

function ensureGroupState(state, { adapterId, chatId, name = '' } = {}) {
  const key = groupKey(adapterId, chatId)
  const id = groupIdFor(adapterId, chatId)
  let group = state.people[id]
  if (!group || group.kind !== 'group') {
    group = {
      id,
      kind: 'group',
      isGroup: true,
      groupKey: key,
      adapterId,
      chatId: String(chatId),
      name: String(name || `未命名群聊`),
      isOwner: false,
      identities: [],
      fingerprints: [],
      members: [],
      memory: '',
      memories: {},
      longMemory: '',
      lessons: [],
      tags: [],
      memoryVersion: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    state.people[id] = group
  }
  group.kind = 'group'
  group.isGroup = true
  group.groupKey = key
  group.adapterId = adapterId
  group.chatId = String(chatId)
  if (!group.name) group.name = String(name || `未命名群聊`)
  else if (name && name !== group.name) group.name = String(name)
  if (!Array.isArray(group.members)) group.members = []
  group.isOwner = false
  normalizePersonMemory(group)
  return group
}

// A brand-new Ouk install starts with both bundled transports switched off;
// the user chooses which one to enable from Settings -> Adapters. Existing
// state files keep whatever preference they already stored.
const FRESH_DISABLED_ADAPTERS = ['delta-chat', 'dsh-im']

function freshState() {
  const state = emptyState()
  state.adapterEnabled = Object.fromEntries(FRESH_DISABLED_ADAPTERS.map((id) => [id, false]))
  return state
}

function emptyState() {
  return {
    version: STATE_VERSION,
    adapterIds: [],
    /** Adapter id → false when the user switched it off from the core card. */
    adapterEnabled: {},
    people: {},
    conversations: {},
    seen: [],
    schedules: [],
    pairCode: '',
    pairCodeExpiresAt: 0,
    mergeCodes: {},
    evolve: { byPerson: {}, counters: {}, drafts: {} },
    knowledge: { version: 2, items: [], memoryVersion: 0 },
    stickers: [],
    trash: [],
  }
}

/** Keep the id namespace predictable: adapters are addressed by string ids. */
function checkAdapterId(id) {
  const value = String(id || '').trim()
  if (!/^[a-z][a-z0-9-]*$/.test(value)) throw new Error(`adapter id 不合法：${id}`)
  return value
}

/**
 * The transport-free half of the bot.
 *
 * It owns people (one record per human, no matter which app they write from),
 * the conversations they have with us, and the code that turns an inbound
 * message into a turn. It knows nothing about Delta Chat or any other
 * transport: adapters push events in through {@link OukCore#receiveMessage}
 * and receive outbound messages through their own `send()`.
 */
export class OukCore {
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.config = config
    this.logger = ctx?.logger
    this.root = path.join(home(), 'ouk')
    this.prompts = new PromptFiles({ dir: path.join(this.root, 'prompts'), logger: this.logger })
    /** Cached English rendering of persona.md / limits.md. */
    this.translator = createTranslator({ ctx: this.ctx, core: this, logger: this.logger })
    this.settingsFile = path.join(this.root, 'settings.json')
    this.settings = new SettingsFile(this.settingsFile, { logger: ctx.logger }).load()
    this.stateFile = path.join(this.root, 'state.json')
    this.auditFile = path.join(this.root, 'audit.jsonl')
    /** @type {Map<string, any>} */
    this.adapters = new Map()
    /** @type {Map<string, any>} */
    this.commands = new Map()
    /** @type {Set<Function>} */
    this.messageHandlers = new Set()
    /** @type {Set<Function>} */
    this.adapterListeners = new Set()
    this.state = emptyState()
    /** Message ids this core sent; the transport echoing them back is not news. */
    this.sentIds = new Set()
    this.outbound = new Outbound(this, { logger: this.logger })
    this.running = false
    /** Runtime-only pause (prompt translation); never written to settings. */
    this.softDisabled = false
    /** Online is a fact the adapter owns; the core only says when to flip it. */
    this.saveChain = Promise.resolve()
    this.saveSeq = 0
    /** Adapters that arrived before the state was loaded (plugin load order). */
    this.pendingAdapters = new Map()
    /** adapterId → factory(): transports are discovered, never self-attached */
    this.adapterFactories = new Map()
    /** Inbound messages that arrived before start() finished. */
    this.pendingMessages = []
    this.startPromise = null
    /** Whoever wants to hear that something changed (settings page stream). */
    this.changeListeners = new Set()
    /** Captured by the plugin after Cordis resolves the optional agentPresets service. */
    this.agentPresetService = null
    this.agentPresetPromptCache = new Map()
    this.trashTimer = null
  }

  /** Subscribe to state changes: adapters starting/stopping, settings, people. */
  onChange(listener) {
    if (typeof listener !== 'function') return () => {}
    this.changeListeners.add(listener)
    return () => this.changeListeners.delete(listener)
  }

  /** Public form for background helpers (prompt translation and the like). */
  emitChange(reason, data = {}) {
    this.#notify(reason, data)
  }

  #notify(reason, data = {}) {
    for (const listener of [...this.changeListeners]) {
      try { listener({ reason, at: Date.now(), ...data }) } catch {}
    }
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  async start() {
    if (this.running) return this.status()
    if (this.startPromise) return this.startPromise
    this.startPromise = this.#start()
      .catch((error) => {
        this.audit('core.start_failed', { error: String(error?.message || error) })
        throw error
      })
      .finally(() => { this.startPromise = null })
    return this.startPromise
  }

  async #start() {
    await fsp.mkdir(this.root, { recursive: true })
    await fsp.mkdir(path.join(this.root, 'people'), { recursive: true })
    await fsp.mkdir(path.join(this.root, 'prompts'), { recursive: true })
    // The two shipped prompt files are the starting persona and hard limits;
    // an existing install keeps whatever the user already wrote.
    for (const [name, fallback] of [['persona.md', DEFAULT_PERSONA], ['limits.md', '']]) {
      const target = path.join(this.root, 'prompts', name)
      if (fs.existsSync(target)) continue
      const shipped = await fsp.readFile(path.join(DEFAULT_PROMPT_DIR, name), 'utf8').catch(() => null)
      await fsp.writeFile(target, shipped ?? fallback)
    }
    // First run on an install that used the single-transport plugin: bring the
    // old data over once, without ever touching the source.
    const hasState = await fsp.stat(this.stateFile).then(() => true, () => false)
    if (!hasState) {
      const migration = await migrateLegacy({ home: path.dirname(this.root) }).catch((error) => ({ migrated: false, reason: String(error?.message || error) }))
      this.audit('core.migrate', migration)
    }
    // A 1.x install already has the user's tuned values in config.json; a
    // fresh settings file inherits them instead of starting from fallbacks.
    const seeded = await seedSettingsFromLegacy({ home: path.dirname(this.root), coreSettings: this.settings })
      .catch((error) => ({ seeded: false, reason: String(error?.message || error) }))
    if (seeded.seeded) {
      this.audit('core.legacy-settings', seeded)
      this.settings.load()
    }
    this.state = await this.#loadState()
    // From here on saves are allowed: before this point `state` is the empty
    // skeleton, and an adapter that attached during plugin load would have
    // written it over the real file.
    this.loaded = true
    try { await purgeExpiredTrash(this) } catch (error) { this.audit('trash.purge_failed', { error: String(error?.message || error) }) }
    if (!this.trashTimer) {
      this.trashTimer = setInterval(() => {
        this.purgeTrash().catch((error) => this.audit('trash.purge_failed', { error: String(error?.message || error) }))
      }, 60 * 60 * 1000)
      this.trashTimer.unref?.()
    }
    this.audit('core.state_loaded', {
      people: Object.keys(this.state.people || {}).length,
      conversations: Object.keys(this.state.conversations || {}).length,
      version: this.state.version,
    })
    // Adapters that the transport plugin attached before this point: start
    // them now, with the real state in hand (they read the enabled flag).
    for (const adapter of [...this.pendingAdapters.values()]) {
      const id = checkAdapterId(adapter.id)
      this.pendingAdapters.delete(id)
      try {
        await this.attachAdapter(adapter)
      } catch (error) {
        this.audit('adapter.instantiate_failed', { adapterId: id, error: String(error?.message || error) })
      }
    }
    // Adapters that registered a factory while the core was booting.
    for (const [id, factory] of this.adapterFactories) {
      if (this.adapters.has(id) || !this.isAdapterEnabled(id)) continue
      try {
        await this.#instantiateAdapter(id, factory)
      } catch (error) {
        this.audit('adapter.instantiate_failed', { adapterId: id, error: String(error?.message || error) })
      }
    }
    this.running = true
    this.audit('core.start', { root: this.root, adapters: this.state.adapterIds.length })
    // Messages that arrived while the state was loading.
    this.flushPendingMessages()
    return this.status()
  }

  /** Manual migration entry point (`migrate({dryRun:true})` prints the plan). */
  migrate(options = {}) {
    return migrateLegacy({ home: path.dirname(this.root), ...options })
  }

  async stop() {
    if (this.trashTimer) clearInterval(this.trashTimer)
    this.trashTimer = null
    if (!this.running) return this.status()
    for (const id of [...this.adapters.keys()]) await this.detachAdapter(id).catch(() => {})
    this.running = false
    this.audit('core.stop', {})
    return this.status()
  }

  /** 1.x session ids point at the old plugin's folders; never resume them. */
  #dropLegacySessions(state) {
    for (const conversation of Object.values(state.conversations || {})) {
      const id = String(conversation.agentSessionId || '')
      if (id && !id.startsWith('ouk-')) {
        conversation.agentSessionId = null
        conversation.agentTurns = 0
      }
    }
    return state
  }

  #ensureGroupWorkspace(groupId) {
    try {
      fs.mkdirSync(path.join(this.personDir(groupId), 'workspace'), { recursive: true })
    } catch {}
  }

  async #loadState() {
    try {
      const raw = await fsp.readFile(this.stateFile, 'utf8')
      const parsed = JSON.parse(raw)
      const state = { ...emptyState(), ...parsed }
      state.people ||= {}
      state.conversations ||= {}
      state.version = STATE_VERSION
      state.seen = Array.isArray(state.seen) ? state.seen : []
      state.schedules = Array.isArray(state.schedules) ? state.schedules : []
      state.trash = Array.isArray(state.trash) ? state.trash : []
      state.adapterEnabled ||= {}
      state.evolve = state.evolve && typeof state.evolve === 'object' ? state.evolve : {}
      state.evolve.byPerson ||= {}
      state.evolve.counters ||= {}
      state.evolve.drafts ||= {}
      ensureKnowledge(state)
      ensureStickers(state)
      for (const person of Object.values(state.people || {})) {
        if (!person || typeof person !== 'object') continue
        normalizePersonMemory(person)
        if (person.kind === 'group') {
          person.isOwner = false
          if (!Array.isArray(person.members)) person.members = []
        }
      }
      // Transcripts written before `seq` existed get numbered once, so the
      // memory keeper knows where to resume without re-reading everything.
      for (const conversation of Object.values(state.conversations)) {
        if (!conversation.history?.length) continue
        let max = Number(conversation.historySeq) || 0
        for (const entry of conversation.history) {
          if (!Number(entry.seq)) entry.seq = max + 1
          max = Math.max(max, Number(entry.seq))
          if (typeof entry.text === 'string') {
            entry.text = decodeFaceTags(entry.text, { hasImage: Array.isArray(entry.attachments) && entry.attachments.length > 0 })
            if (Array.isArray(entry.mentions) && entry.mentions.length) {
              entry.text = normalizeMentionText(entry.text, entry.mentions)
            }
          }
          if (entry.quote && typeof entry.quote.text === 'string') entry.quote.text = decodeFaceTags(entry.quote.text)
        }
        conversation.historySeq = max
      }
      // v3: memory belongs to the person, not the conversation. A person is one
      // human across every adapter, so remembering them must not be locked
      // inside one transport's chat. Old per-conversation memory is copied up.
      for (const conversation of Object.values(state.conversations)) {
        const person = conversation.personId ? state.people[conversation.personId] : null
        if (!person) continue
        // Groups have their own memory and migration below; don't let the v3
        // human-memory lift jump their memory cursor over unread history.
        if (conversation.isGroup || person.kind === 'group') continue
        person.memory ||= ''
        person.memories ||= {}
        person.longMemory ||= ''
        person.memoryVersion = Number(person.memoryVersion) || 0
        if (!Array.isArray(person.lessons)) person.lessons = []
        if (!person.memory && conversation.memory) person.memory = conversation.memory
        for (const [word, line] of Object.entries(conversation.memories || {})) {
          if (!person.memories[word]) person.memories[word] = line
        }
        if (!person.longMemory && conversation.longMemory) person.longMemory = conversation.longMemory
        conversation.memoryUpto = Number(conversation.memoryUpto) || Number(conversation.historySeq) || 0
      }
      // Group chats are their own participants: give each one a stable entity
      // and memory, and adopt older group conversations whose personId was null.
      for (const conversation of Object.values(state.conversations)) {
        if (!conversation.isGroup) continue
        const group = ensureGroupState(state, {
          adapterId: conversation.adapterId,
          chatId: conversation.chatId,
          name: conversation.name || '',
        })
        conversation.personId = group.id
        this.#ensureGroupWorkspace(group.id)
        if (conversation.groupThoughtSeq === undefined || conversation.groupThoughtSeq === null) {
          conversation.groupThoughtSeq = Number(conversation.historySeq) || 0
        }
        if (conversation.groupJudgeSeq === undefined || conversation.groupJudgeSeq === null) {
          conversation.groupJudgeSeq = Number(conversation.groupThoughtSeq) || 0
        }
        let migratedLegacy = false
        if (!group.memory && conversation.memory) { group.memory = conversation.memory; migratedLegacy = true }
        if (!group.longMemory && conversation.longMemory) { group.longMemory = conversation.longMemory; migratedLegacy = true }
        group.memories = group.memories && typeof group.memories === 'object' ? group.memories : {}
        for (const [word, line] of Object.entries(conversation.memories || {})) {
          if (!group.memories[word]) { group.memories[word] = line; migratedLegacy = true }
        }
        if (!Array.isArray(group.members)) group.members = []
        for (const entry of Array.isArray(conversation.history) ? conversation.history : []) {
          if (!entry?.personId || entry.personId === group.id) continue
          const memberPerson = state.people[entry.personId]
          if (!memberPerson || memberPerson.kind === 'group') continue
          if (!group.members.some((member) => member?.personId === entry.personId)) {
            group.members.push({
              personId: entry.personId,
              externalId: null,
              name: entry.name || memberPerson.name || '',
              address: '',
            })
          }
        }
        if (migratedLegacy && !Number(conversation.memoryUpto)) {
          conversation.memoryUpto = Number(conversation.historySeq) || 0
        } else {
          conversation.memoryUpto = Number(conversation.memoryUpto) || 0
        }
      }
      return this.#dropLegacySessions(state)
    } catch (error) {
      // Never silently start with an empty state: that would overwrite a real
      // file on the next save. Keep a copy and refuse to start instead.
      if (error?.code !== 'ENOENT') {
        const backup = `${this.stateFile}.corrupt-${Date.now()}`
        await fsp.copyFile(this.stateFile, backup).catch(() => {})
        throw new Error(`state.json 读不出来（已备份到 ${backup}），拒绝用空状态启动：${error?.message || error}`)
      }
      return freshState()
    }
  }

  /** Serialized: many small writes (dedupe, people) queue instead of racing. */
  save() {
    if (!this.loaded) return Promise.resolve()
    const people = Object.keys(this.state.people || {}).length
    const conversations = Object.keys(this.state.conversations || {}).length
    if (people === 0 && conversations === 0 && (this._lastPeople || 0) > 0) {
      this.audit('core.save_emptied', { was: this._lastPeople })
      this.logger?.warn?.('[ouk] state 从非空被写成了空，已记录 core.save_emptied')
    }
    this._lastPeople = people
    const dir = this.root
    const target = this.stateFile
    const body = () => JSON.stringify(this.state, null, 2)
    this.saveChain = (this.saveChain || Promise.resolve()).then(async () => {
      await fsp.mkdir(dir, { recursive: true })
      const tmp = `${target}.${process.pid}.${++this.saveSeq}.tmp`
      await fsp.writeFile(tmp, body())
      await fsp.rename(tmp, target)
    }).catch((error) => {
      this.logger?.warn?.(`[ouk] save: ${error?.message || error}`)
    })
    return this.saveChain
  }

  audit(event, data = {}) {
    try {
      fs.mkdirSync(path.dirname(this.auditFile), { recursive: true })
      fs.appendFileSync(this.auditFile, `${JSON.stringify({ at: nowIso(), event, ...data })}\n`)
    } catch {}
  }

  // ── adapters ─────────────────────────────────────────────────────────────

  /**
   * Register a transport. The adapter is started here; a failing `start()`
   * leaves the rest of the core running and shows up in {@link status}.
   */
  async attachAdapter(adapter = {}) {
    const id = checkAdapterId(adapter.id)
    if (this.adapters.has(id)) return this.adapters.get(id).status
    // Plugin load order is not guaranteed: the transport often attaches while
    // the core is still reading its state. Defer the start instead of running
    // against the empty skeleton.
    if (!this.loaded) {
      this.pendingAdapters.set(id, adapter)
      this.audit('adapter.deferred', { adapterId: id })
      return { id, displayName: adapter.displayName || id, state: 'waiting', capabilities: { ...DEFAULT_CAPABILITIES, ...(adapter.capabilities || {}) } }
    }
    const capabilities = { ...DEFAULT_CAPABILITIES, ...(adapter.capabilities || {}) }
    const record = {
      id,
      adapter,
      capabilities,
      state: 'starting',
      error: null,
      startedAt: Date.now(),
      status: { id, displayName: adapter.displayName || id, state: 'starting', capabilities },
    }
    this.adapters.set(id, record)
    if (!this.state.adapterIds.includes(id)) {
      this.state.adapterIds.push(id)
      await this.save()
    }
    record.retries = 0
    // The core owns the on/off switch: an adapter switched off stays registered
    // (so its card keeps showing) but is never started until switched on.
    const enabled = this.isAdapterEnabled(id) && this.enabled
    record.status.enabled = enabled
    this.audit('adapter.attach', { adapterId: id, enabled })
    if (!enabled) {
      record.state = 'disabled'
      record.status.state = 'disabled'
      record.adapter.setEnabled?.({ core: this, enabled: false })
      this.#announceAdapter(record)
      return record.status
    }
    const ok = await this.#tryStart(record)
    record.adapter.setEnabled?.({ core: this, enabled: true })
    this.#announceAdapter(record)
    mountAdapterTools(this, record)
    if (!ok) this.#scheduleRetry(record)
    return record.status
  }

  async #tryStart(record) {
    if (!this.enabled || !this.isAdapterEnabled(record.id)) {
      record.state = 'disabled'
      record.status.state = 'disabled'
      record.status.enabled = false
      return false
    }
    try {
      await record.adapter.start?.({ core: this })
      record.state = 'up'
      record.error = null
      record.status.state = 'up'
      delete record.status.error
      this.#notify('adapter', { adapterId: record.id, state: 'up', addr: record.adapter?.addr || null })
      return true
    } catch (error) {
      record.state = 'down'
      record.error = String(error?.message || error)
      record.status.state = 'down'
      record.status.error = record.error
      this.audit('adapter.error', { adapterId: record.id, error: record.error })
      this.logger?.warn?.(`[ouk:${record.id}] start failed: ${record.error}`)
      this.#notify('adapter', { adapterId: record.id, state: 'down', error: record.error })
      return false
    }
  }

  /** Listen for adapters coming up (the RPC tool rebuilds its description). */
  onAdapterAttach(fn) {
    if (typeof fn !== 'function') return () => {}
    this.adapterListeners.add(fn)
    return () => this.adapterListeners.delete(fn)
  }

  #announceAdapter(record) {
    for (const fn of this.adapterListeners) {
      try { fn(record) } catch {}
    }
  }

  /** Adapters that can explain their own low-level RPC to the model. */
  rpcAdapters() {
    return [...this.adapters.values()]
      .filter((record) => record.capabilities?.rpc && typeof record.adapter.rpcCall === 'function')
      .map((record) => ({
        id: record.id,
        displayName: record.adapter.displayName || record.id,
        help: String(record.adapter.rpcHelp || '').trim(),
      }))
  }

  /** Call one adapter's native RPC. Only the adapter knows its namespace. */
  async rpc(adapterId, method, params = [], context = null) {
    const record = this.adapters.get(checkAdapterId(adapterId))
    if (!record) throw new Error(`no adapter ${adapterId}`)
    if (!record.capabilities?.rpc || typeof record.adapter.rpcCall !== 'function') {
      throw new Error(`adapter ${adapterId} does not expose RPC`)
    }
    const name = String(method || '').trim()
    if (!/^[a-z0-9_]{2,64}$/i.test(name)) throw new Error('method must look like snake_case')
    if (!Array.isArray(params)) throw new Error('params must be an array')
    return record.adapter.rpcCall(name, params, context)
  }

  /**
   * A transport plugin announces itself here; the core decides when to create
   * and start it, so a transport never attaches behind the core's back and the
   * settings page owns the switch.
   */
  registerAdapter(id, factory) {
    const key = checkAdapterId(id)
    if (typeof factory !== 'function') throw new TypeError('registerAdapter needs a factory function')
    this.adapterFactories.set(key, factory)
    this.audit('adapter.registered', { adapterId: key })
    this.#notify('adapter', { adapterId: key, state: 'registered' })
    if (this.loaded && this.running && this.enabled && this.isAdapterEnabled(key) && !this.adapters.has(key)) {
      this.#instantiateAdapter(key, factory).catch((error) => {
        this.logger?.warn?.(`[ouk:${key}] start: ${error?.message || error}`)
      })
    }
    return () => this.unregisterAdapter(key)
  }

  async unregisterAdapter(id) {
    const key = checkAdapterId(id)
    this.adapterFactories.delete(key)
    if (this.adapters.has(key)) await this.detachAdapter(key).catch(() => {})
    return true
  }

  async #instantiateAdapter(id, factory) {
    if (this.adapters.has(id)) return this.adapters.get(id).status
    const adapter = await factory({ core: this })
    if (!adapter) return null
    return this.attachAdapter(adapter)
  }

  isAdapterEnabled(id) {
    return this.state.adapterEnabled?.[id] !== false
  }

  /**
   * Switch an attached adapter on or off. Off stops the transport without
   * forgetting it; on starts it again. The preference survives restarts.
   */
  async setAdapterEnabled(id, enabled = true) {
    const key = checkAdapterId(id)
    const on = Boolean(enabled)
    this.state.adapterEnabled ||= {}
    if (on) delete this.state.adapterEnabled[key]
    else this.state.adapterEnabled[key] = false
    await this.save()
    const record = this.adapters.get(key)
    if (!record) {
      const factory = this.adapterFactories.get(key)
      if (on && factory && this.enabled) {
        await this.#instantiateAdapter(key, factory)
        return { id: key, enabled: true, state: this.adapters.get(key)?.state || 'starting' }
      }
      return { id: key, enabled: false, state: on && factory ? 'disabled' : 'absent' }
    }
    if (!this.enabled) {
      if (record.retryTimer) clearTimeout(record.retryTimer)
      record.retryTimer = null
      record.state = 'disabled'
      record.status.state = 'disabled'
      record.status.enabled = false
      this.audit('adapter.enabled', { adapterId: key, enabled: on, kernel: false })
      this.#notify('adapter', { adapterId: key, state: 'disabled' })
      return record.status
    }
    record.status.enabled = on
    if (record.retryTimer) clearTimeout(record.retryTimer)
    record.retryTimer = null
    if (!on) {
      try {
        await record.adapter.stop?.()
      } catch (error) {
        this.logger?.warn?.(`[ouk:${key}] stop failed: ${error?.message || error}`)
      }
      record.state = 'disabled'
      record.status.state = 'disabled'
      delete record.status.error
      this.#notify('adapter', { adapterId: key, state: 'disabled' })
    } else {
      record.state = 'starting'
      record.status.state = 'starting'
      this.#notify('adapter', { adapterId: key, state: 'starting' })
      const ok = await this.#tryStart(record)
      if (!ok) this.#scheduleRetry(record)
    }
    record.adapter.setEnabled?.({ core: this, enabled: on })
    this.audit('adapter.enabled', { adapterId: key, enabled: on })
    return record.status
  }

  /** Retry a down adapter now (the timer calls this too). */
  async retryAdapter(id) {
    const record = this.adapters.get(checkAdapterId(id))
    if (!record || record.state === 'up') return record?.status ?? null
    record.retries = (record.retries || 0) + 1
    const ok = await this.#tryStart(record)
    if (!ok) this.#scheduleRetry(record)
    return record.status
  }

  #scheduleRetry(record) {
    if (!this.running || !this.enabled || !this.isAdapterEnabled(record.id) || record.retryTimer) return
    const max = Number(this.settings.get('retryMax')) || 0
    if ((record.retries || 0) >= max) return
    const every = Math.max(1, Number(this.settings.get('retryEveryMinutes')) || 30) * 60_000
    record.retryTimer = setTimeout(() => {
      record.retryTimer = null
      if (!this.adapters.has(record.id) || record.state === 'up') return
      this.retryAdapter(record.id).catch(() => {})
    }, every)
    record.retryTimer.unref?.()
  }

  /** Master switch. Off is silence, never data loss. */
  get enabled() {
    return !this.softDisabled && this.setting('enabled') !== false
  }

  async #applyAdapters(want) {
    if (!want) {
      for (const record of this.adapters.values()) {
        if (record.retryTimer) clearTimeout(record.retryTimer)
        record.retryTimer = null
        try { await record.adapter.stop?.() } catch (error) {
          this.logger?.warn?.(`[ouk:${record.id}] stop on disable: ${error?.message || error}`)
        }
        record.state = 'disabled'
        record.status.state = 'disabled'
        record.status.enabled = false
      }
      return
    }
    for (const record of this.adapters.values()) {
      record.status.enabled = this.isAdapterEnabled(record.id)
      if (!record.status.enabled) {
        record.state = 'disabled'
        record.status.state = 'disabled'
        continue
      }
      record.state = 'starting'
      record.status.state = 'starting'
      if (!(await this.#tryStart(record))) this.#scheduleRetry(record)
    }
  }

  async setEnabled(on) {
    const want = Boolean(on)
    await this.saveSettings({ enabled: want })
    this.audit('core.enabled', { enabled: want })
    await this.#applyAdapters(want && !this.softDisabled)
    this.#notify('enabled', { enabled: this.enabled })
    return { enabled: this.enabled, adapters: [...this.adapters.keys()] }
  }

  /** Pause without writing the enabled setting; used while prompts are translated. */
  async setSoftEnabled(on) {
    const want = Boolean(on)
    if (this.softDisabled === !want) return this.enabled
    this.softDisabled = !want
    this.audit('core.soft_enabled', { enabled: want })
    await this.#applyAdapters(want && this.setting('enabled') !== false)
    this.#notify('enabled', { enabled: this.enabled, soft: true })
    return this.enabled
  }

  /** A transport reports its own failure (RPC process died, network gone). */
  markAdapterDown(adapterId, reason = '') {
    const record = this.adapters.get(checkAdapterId(adapterId))
    if (!record) return false
    record.state = 'down'
    record.error = String(reason || record.error || '')
    record.status.state = 'down'
    if (record.error) record.status.error = record.error
    this.audit('adapter.down', { adapterId: record.id, error: record.error })
    this.#notify('adapter', { adapterId: record.id, state: 'down', error: record.error })
    return true
  }

  async detachAdapter(id) {
    const key = checkAdapterId(id)
    const record = this.adapters.get(key)
    if (!record) return false
    this.adapters.delete(key)
    if (record.retryTimer) clearTimeout(record.retryTimer)
    record.retryTimer = null
    try {
      await record.adapter.stop?.()
    } catch (error) {
      this.logger?.warn?.(`[ouk:${key}] stop failed: ${error?.message || error}`)
    }
    unmountAdapterTools(record)
    this.engine?.resetAdapter?.(key)
    this.audit('adapter.detach', { adapterId: key })
    this.#notify('adapter', { adapterId: key, state: 'absent' })
    return true
  }

  capabilities(id) {
    return this.adapters.get(checkAdapterId(id))?.capabilities || { ...DEFAULT_CAPABILITIES }
  }

  /** Adapter-specific `[command]` handlers, checked by the core first. */
  registerCommands(adapterId, handlers = {}) {
    this.commands.set(checkAdapterId(adapterId), { ...(handlers || {}) })
    return () => this.commands.delete(adapterId)
  }

  // ── inbound ──────────────────────────────────────────────────────────────

  registerSentId(adapterId, chatId, messageId) {
    if (messageId === undefined || messageId === null) return
    this.sentIds.add(`${adapterId}\u0000${chatId}\u0000${messageId}`)
    if (this.sentIds.size > SEEN_LIMIT) {
      const first = this.sentIds.values().next().value
      this.sentIds.delete(first)
    }
  }

  /**
   * Replay what arrived while the state was still loading. Called by the
   * engine once it is subscribed, so nothing is lost and nothing runs twice.
   */
  flushPendingMessages() {
    // Nothing to hand the message to yet: keep it for the next call.
    if (!this.messageHandlers.size) return 0
    const list = this.pendingMessages.splice(0)
    for (const event of list) {
      try {
        this.receiveMessage(event)
      } catch (error) {
        this.audit('message.replay_failed', { error: String(error?.message || error) })
      }
    }
    return list.length
  }

  onMessage(handler) {
    this.messageHandlers.add(handler)
    return () => this.messageHandlers.delete(handler)
  }

  /**
   * The one entry point a transport calls when something arrives. Returns
   * nothing: processing is queued by whoever listens through {@link onMessage}.
   */
  receiveMessage(event = {}) {
    if (this.loaded && !this.enabled) {
      this.audit('message.ignored', { adapterId: event.adapterId, chatId: event.chat?.id ?? null, reason: 'core-disabled' })
      return null
    }
    if (!this.loaded) {
      // Nothing may be written before the state is read; keep the message and
      // replay it once the core is up (bounded, so a stuck start cannot grow).
      if (this.pendingMessages.length < 200) this.pendingMessages.push(event)
      return null
    }
    const adapterId = checkAdapterId(event.adapterId)
    const chatId = event.chat?.id
    if (chatId === undefined || chatId === null) throw new Error('receiveMessage 需要 chat.id')
    const messageId = event.message?.id
    const dedupeKey = `${adapterId}\u0000${chatId}\u0000${messageId ?? ''}`
    if (messageId !== undefined && messageId !== null) {
      if (this.sentIds.has(dedupeKey)) {
        this.audit('message.echo', { adapterId, chatId, messageId })
        return null
      }
      if (this.state.seen.includes(dedupeKey)) {
        this.audit('message.duplicate', { adapterId, chatId, messageId })
        return null
      }
      this.state.seen.push(dedupeKey)
      if (this.state.seen.length > SEEN_LIMIT) this.state.seen.splice(0, this.state.seen.length - SEEN_LIMIT)
      this.save().catch(() => {})
    }
    const isGroup = Boolean(event.chat?.isGroup)
    const addressedRaw = event.message?.addressed ?? event.addressed
    const addressed = addressedRaw === undefined ? !isGroup : Boolean(addressedRaw)
    const normalizeMember = (raw) => {
      if (!raw || typeof raw !== 'object') return null
      return {
        id: raw.id ?? raw.contactId ?? raw.externalId ?? null,
        address: String(raw.address || '').trim().toLowerCase(),
        name: String(raw.name || raw.displayName || ''),
        fingerprint: raw.fingerprint ? String(raw.fingerprint) : null,
        isSelf: Boolean(raw.isSelf),
        ...(raw.isBot === true ? { isBot: true } : {}),
        ...(['owner', 'admin', 'member'].includes(raw.role) ? { role: raw.role } : {}),
      }
    }
    const normalizeMention = (raw) => {
      if (raw && typeof raw === 'object') {
        return {
          id: raw.id ?? raw.contactId ?? null,
          address: String(raw.address || '').trim().toLowerCase(),
          name: String(raw.name || raw.displayName || ''),
          personId: raw.personId || null,
          isSelf: Boolean(raw.isSelf),
          ...(raw.isBot === true ? { isBot: true } : {}),
          ...(['owner', 'admin', 'member'].includes(raw.role) ? { role: raw.role } : {}),
        }
      }
      return { id: raw ?? null, address: '', name: '', personId: null, isSelf: false }
    }
    const attachments = Array.isArray(event.message?.attachments) ? event.message.attachments : []
    const normalized = {
      adapterId,
      chat: {
        id: chatId,
        name: String(event.chat?.name || ''),
        isGroup,
        platform: String(event.chat?.platform || ''),
        address: event.chat?.address ? String(event.chat.address) : null,
        members: (Array.isArray(event.chat?.members) ? event.chat.members : []).map(normalizeMember).filter(Boolean),
      },
      sender: {
        id: event.sender?.id ?? null,
        address: String(event.sender?.address || ''),
        name: String(event.sender?.name || ''),
        fingerprint: event.sender?.fingerprint ? String(event.sender.fingerprint) : null,
        ...(event.sender?.isBot === true ? { isBot: true } : {}),
        ...(['owner', 'admin', 'member'].includes(event.sender?.role) ? { role: event.sender.role } : {}),
      },
      message: {
        id: messageId ?? null,
        text: decodeFaceTags(String(event.message?.text ?? ''), { hasImage: attachments.length > 0 }),
        at: Number(event.message?.at) || Date.now(),
        attachments,
        quote: event.message?.quote && typeof event.message.quote === 'object'
          ? {
            text: decodeFaceTags(String(event.message.quote.text || '')),
            messageId: event.message.quote.messageId ?? null,
            authorId: event.message.quote.authorId ?? null,
            author: String(event.message.quote.author || ''),
          }
          : null,
        quotedId: event.message?.quotedId ?? event.message?.quote?.messageId ?? null,
        mentions: (Array.isArray(event.message?.mentions) ? event.message.mentions : []).map(normalizeMention),
        addressed,
        sticker: Boolean(event.message?.sticker),
        viewType: event.message?.viewType ? String(event.message.viewType) : null,
        senderRole: ['owner', 'admin', 'member'].includes(event.sender?.role) ? event.sender.role : null,
      },
      addressed,
      raw: event.raw ?? null,
      receivedAt: Date.now(),
    }
    const person = this.resolvePerson({
      adapterId,
      address: normalized.sender.address,
      name: normalized.sender.name,
      fingerprint: normalized.sender.fingerprint,
      isBot: normalized.sender.isBot === true,
    })
    const conversation = this.ensureConversation({
      adapterId,
      chatId,
      name: normalized.chat.name,
      isGroup: normalized.chat.isGroup,
      platform: normalized.chat.platform,
      address: normalized.chat.address || normalized.sender.address,
      personId: normalized.chat.isGroup ? null : person.personId,
    })
    const senderPerson = this.person(person.personId)
    if (!normalized.sender.name) normalized.sender.name = senderPerson?.name || ''
    conversation.lastIncomingAt = normalized.message.at || Date.now()
    conversation.lastSenderPersonId = person.personId
    conversation.lastSenderName = normalized.sender.name || ''
    this.refreshWorkspaceTitle(conversation.personId)
    normalized.personId = person.personId
    normalized.conversationKey = conversation.key
    const group = normalized.chat.isGroup ? this.person(conversation.personId) : null
    if (group?.kind === 'group') {
      this.syncGroupMembers(group, {
        adapterId,
        members: normalized.chat.members,
        sender: {
          id: normalized.sender.id,
          address: normalized.sender.address,
          name: normalized.sender.name,
          isBot: normalized.sender.isBot === true,
          ...(normalized.sender.role ? { role: normalized.sender.role } : {}),
        },
        senderPersonId: person.personId,
      })
      normalized.groupId = group.id
      normalized.message.mentions = normalized.message.mentions.map((mention) => {
        const byAddr = mention.address
          ? group.members.find((member) => String(member?.address || '').toLowerCase() === mention.address)
          : null
        const byId = mention.id !== null && mention.id !== undefined
          ? group.members.find((member) => String(member?.externalId ?? '') === String(mention.id))
          : null
        const member = byAddr || byId
        let targetId = mention.personId || member?.personId || null
        let targetPerson = targetId ? this.person(targetId) : null
        if (!targetPerson && mention.address) {
          try {
            targetPerson = this.person(this.resolvePerson({
              adapterId,
              address: mention.address,
              name: mention.name,
              isBot: mention.isBot === true,
            }).personId)
          } catch {}
        }
        return {
          ...mention,
          id: mention.id ?? member?.externalId ?? null,
          name: mention.name || member?.name || targetPerson?.name || '',
          address: mention.address || member?.address || '',
          personId: targetPerson?.id || targetId || null,
        }
      })
    }
    normalized.message.text = normalizeMentionText(normalized.message.text, normalized.message.mentions)
    this.audit('message.in', {
      adapterId,
      chatId,
      messageId: normalized.message.id,
      chars: normalized.message.text.length,
      attachments: normalized.message.attachments.length,
    })
    for (const handler of this.messageHandlers) {
      try {
        const result = handler(normalized)
        if (result?.catch) result.catch((error) => this.logger?.warn?.(`[ouk] message handler: ${error?.message || error}`))
      } catch (error) {
        this.logger?.warn?.(`[ouk] message handler: ${error?.message || error}`)
      }
    }
    return normalized
  }

  // ── conversations ───────────────────────────────────────────────────────

  /** Name used in prompts: settings override, then plugin config, then default. */
  /** How a transport calls itself, for prompts that say where the bot is. */
  adapterLabel(adapterId) {
    const record = this.adapters.get(String(adapterId || ''))
    return String(record?.status?.displayName || record?.id || 'a messenger')
  }

  displayName() {
    return String(this.settings.get('displayName') || this.state.settings?.displayName || this.config.displayName || '大肥鱼')
  }

  /** One typed knob; see CORE_SETTINGS for the full list. */
  setting(key) {
    return this.settings.get(key)
  }

  /** Delete expired trash entries now (also called hourly by the core timer). */
  purgeTrash(now = Date.now()) {
    return purgeExpiredTrash(this, { now })
  }

  /** Persist a settings patch and return the whole typed set. */
  async saveSettings(patch) {
    const values = await this.settings.save(patch)
    // `displayName` is also mirrored into state.settings for old readers.
    if ('displayName' in patch) {
      this.state.settings = this.state.settings || {}
      this.state.settings.displayName = values.displayName
      const displayName = String(values.displayName || '').trim()
      if (displayName) {
        for (const record of this.adapters.values()) {
          const adapter = record?.adapter
          if (typeof adapter?.syncDisplayName !== 'function') continue
          try {
            await adapter.syncDisplayName(displayName)
          } catch (error) {
            this.audit('adapter.display_name_failed', {
              adapterId: record.id,
              error: String(error?.message || error).slice(0, 160),
            })
          }
        }
      }
    }
    await this.syncAvatarIfChanged()
    this.audit('settings.save', { keys: Object.keys(patch) })
    if ('trashRetentionDays' in patch) {
      try { await this.purgeTrash() } catch (error) { this.audit('trash.purge_failed', { error: String(error?.message || error) }) }
    }
    return values
  }

  /** Push the central avatar to adapters when its content changed since the last sync. */
  async syncAvatarIfChanged({ force = false } = {}) {
    const target = path.join(this.root, 'avatar.png')
    let data
    try {
      data = await fsp.readFile(target)
    } catch {
      return false
    }
    const hash = createHash('sha256').update(data).digest('hex')
    if (!force && hash === String(this.setting('avatarHash') || '')) return false
    let failed = false
    for (const record of this.adapters.values()) {
      const adapter = record?.adapter
      if (typeof adapter?.syncAvatar !== 'function') continue
      try {
        await adapter.syncAvatar(target)
      } catch (error) {
        failed = true
        this.audit('adapter.avatar_failed', { adapterId: record.id, error: String(error?.message || error) })
      }
    }
    if (!failed) await this.settings.save({ avatarHash: hash })
    return !failed
  }

  async setDisplayName(name) {
    const displayName = String(name || '').trim()
    await this.saveSettings({ displayName })
    await this.save()
  }

  async setAvatar(source) {
    const input = String(source || '').trim()
    if (!input) throw new Error('头像文件路径为空')
    const resolved = path.resolve(input)
    const target = path.join(this.root, 'avatar.png')
    await fsp.mkdir(this.root, { recursive: true })
    await fsp.copyFile(resolved, target)
    this.audit('self.avatar', { source: resolved })
    await this.syncAvatarIfChanged({ force: true })
    return target
  }

  static conversationKey(adapterId, chatId) {
    return `${adapterId}:${chatId}`
  }

  /** Conversations by their own id (state maps are keyed `adapterId:chatId`). */
  conversationById(chatId) {
    const wanted = String(chatId)
    return Object.values(this.state.conversations).find((conversation) => conversation.chatId === wanted) || null
  }

  /** Which conversation the agent session belongs to (tool calls arrive this way). */
  /**
   * What the model needs to know about the transport(s) in use. Adapters own
   * this text: the core never names a product in its own prompt.
   */
  transportBrief(adapterId = null, platform = '') {
    const records = adapterId
      ? [this.adapters.get(adapterId)].filter(Boolean)
      : [...this.adapters.values()]
    const labels = records.map((record) => record.status.displayName || record.id).filter(Boolean)
    const notes = records.map((record) => String(record.adapter.brief?.() || '').trim()).filter(Boolean)
    return {
      label: String(platform || '').trim() || (labels.length ? labels.join('、') : '聊天软件'),
      notes: notes.join('\n'),
    }
  }

  /** True when the session running this tool call belongs to the owner's chat. */
  isOwnerExecution(exec) {
    const session = String(exec?.agent?.session?.id || exec?.agent?.id || exec?.session?.id || '')
    const conversation = this.conversationForSession(session)
    return Boolean(conversation && this.person(conversation.personId)?.isOwner)
  }

  conversationForSession(sessionId) {
    const wanted = String(sessionId || '')
    if (!wanted) return null
    return Object.values(this.state.conversations).find((conversation) => conversation.agentSessionId === wanted) || null
  }

  setConversationSession(key, sessionId) {
    const conversation = this.state.conversations[key]
    if (!conversation || !sessionId) return
    conversation.agentSessionId = String(sessionId)
    conversation.agentSessionAt = Date.now()
    this.save().catch(() => {})
  }

  setConversationTurns(key, turns) {
    const conversation = this.state.conversations[key]
    if (!conversation) return
    conversation.agentTurns = Number(turns) || 0
    this.save().catch(() => {})
  }

  conversation(adapterId, chatId) {
    return this.state.conversations[OukCore.conversationKey(checkAdapterId(adapterId), chatId)] || null
  }

  /**
   * A conversation is one chat in one transport; the person behind it is what
   * the rest of the core talks about. Created on first contact.
   */
  ensureConversation({ adapterId, chatId, name = '', isGroup = false, platform = '', address = null, personId = null } = {}) {
    const key = OukCore.conversationKey(checkAdapterId(adapterId), chatId)
    const group = isGroup
      ? ensureGroupState(this.state, { adapterId, chatId, name })
      : null
    if (group) this.#ensureGroupWorkspace(group.id)
    if (group && name && group.name !== String(name)) group.name = String(name)
    const ownerId = group ? group.id : personId || null
    let conversation = this.state.conversations[key]
    if (!conversation) {
      conversation = {
        key,
        adapterId,
        chatId: String(chatId),
        personId: ownerId,
        name: String(name || ''),
        platform: String(platform || ''),
        address: address ? String(address) : null,
        isGroup: Boolean(isGroup),
        createdAt: Date.now(),
        lastIncomingAt: 0,
        lastReplyAt: 0,
        history: [],
        longMemory: '',
        memoryUpto: 0,
        mood: '',
        moodAt: 0,
        ...(isGroup ? { groupThoughtSeq: 0, groupJudgeSeq: 0 } : {}),
      }
      this.state.conversations[key] = conversation
      this.audit('conversation.create', { adapterId, chatId, personId: conversation.personId, isGroup: Boolean(isGroup) })
      this.save().catch(() => {})
    } else {
      if (name) conversation.name = String(name)
      if (platform) conversation.platform = String(platform)
      if (group) conversation.personId = group.id
      else if (personId) conversation.personId = personId
      if (address) conversation.address = String(address)
      conversation.isGroup = Boolean(isGroup)
      if (group && conversation.groupThoughtSeq === undefined) conversation.groupThoughtSeq = Number(conversation.historySeq) || 0
      if (group && conversation.groupJudgeSeq === undefined) conversation.groupJudgeSeq = Number(conversation.groupThoughtSeq) || 0
      if (group) this.save().catch(() => {})
    }
    return conversation
  }

  /** The durable entity behind a group conversation (also used by tools/prompts). */
  ensureGroup({ adapterId, chatId, name = '' } = {}) {
    const id = checkAdapterId(adapterId)
    const group = ensureGroupState(this.state, { adapterId: id, chatId, name })
    this.#ensureGroupWorkspace(group.id)
    return group
  }

  /** Keep the group roster and each member's stable person record in sync. */
  syncGroupMembers(group, { adapterId, members = [], sender = null, senderPersonId = null } = {}) {
    if (!group || group.kind !== 'group') return false
    if (!Array.isArray(group.members)) group.members = []
    let changed = false
    const asId = (value) => (value === undefined || value === null ? '' : String(value))
    const upsert = (entry = {}) => {
      const ext = entry.externalId === undefined || entry.externalId === null ? '' : asId(entry.externalId)
      const addr = String(entry.address || '').trim().toLowerCase()
      let member = null
      if (entry.personId) member = group.members.find((item) => item?.personId === entry.personId)
      if (!member && ext) member = group.members.find((item) => asId(item?.externalId) === ext)
      if (!member && addr) member = group.members.find((item) => String(item?.address || '').toLowerCase() === addr)
      if (!member) {
        if (!entry.personId && !ext && !addr) return null
        member = { personId: entry.personId || null, externalId: entry.externalId ?? null, name: '', address: '' }
        group.members.push(member)
        changed = true
      }
      const next = { ...member }
      if (entry.personId) next.personId = entry.personId
      if (entry.externalId !== undefined && entry.externalId !== null) next.externalId = entry.externalId
      if (entry.name) next.name = String(entry.name)
      if (addr) next.address = addr
      if (entry.isBot === true) next.isBot = true
      if (['owner', 'admin', 'member'].includes(entry.role)) next.role = entry.role
      if (entry.lastSeenAt) next.lastSeenAt = entry.lastSeenAt
      if (JSON.stringify(next) !== JSON.stringify(member)) {
        Object.assign(member, next)
        changed = true
      }
      return member
    }
    if (senderPersonId) {
      const senderPerson = this.person(senderPersonId)
      this.#refreshPersonName(senderPerson, sender?.name)
      upsert({
        personId: senderPersonId,
        externalId: sender?.id ?? null,
        name: sender?.name || senderPerson?.name || '',
        address: sender?.address || '',
        isBot: sender?.isBot === true,
        ...(['owner', 'admin', 'member'].includes(sender?.role) ? { role: sender.role } : {}),
        lastSeenAt: Date.now(),
      })
    }
    for (const raw of Array.isArray(members) ? members : []) {
      if (!raw || typeof raw !== 'object' || raw.isSelf) continue
      const ext = raw.id ?? raw.contactId ?? raw.externalId ?? null
      const addr = String(raw.address || '').trim().toLowerCase()
      let memberPersonId = raw.personId || null
      if (!memberPersonId && addr) {
        try {
          memberPersonId = this.resolvePerson({
            adapterId,
            address: addr,
            name: raw.name || raw.displayName || '',
            fingerprint: raw.fingerprint || null,
            isBot: raw.isBot === true,
          }).personId
        } catch {}
      }
      if (!memberPersonId && !ext && !addr) continue
      if (memberPersonId) this.#refreshPersonName(this.person(memberPersonId), raw.name || raw.displayName || '')
      upsert({
        personId: memberPersonId,
        externalId: ext,
        name: raw.name || raw.displayName || '',
        address: addr,
        isBot: raw.isBot === true,
        ...(['owner', 'admin', 'member'].includes(raw.role) ? { role: raw.role } : {}),
      })
    }
    if (changed) {
      group.updatedAt = Date.now()
      this.save().catch(() => {})
    }
    return changed
  }

  // ── people ───────────────────────────────────────────────────────────────

  /** Keep a known person's display name in step with the adapter's latest name. */
  #refreshPersonName(person, name) {
    const next = String(name || '').trim()
    if (!person || person.kind === 'group' || !next || person.name === next) return false
    person.name = next
    this.save().catch(() => {})
    return true
  }

  /**
   * Which human wrote this? Rules, in order: a known fingerprint (the owner),
   * an identity already bound to a person, or a brand new person record.
   */
  resolvePerson({ adapterId, address = '', name = '', fingerprint = null, isBot = false } = {}) {
    const id = checkAdapterId(adapterId)
    const addr = String(address || '').trim().toLowerCase()
    const fp = canonicalFingerprint(fingerprint)
    if (fp) {
      for (const person of Object.values(this.state.people)) {
        if (person.kind === 'group') continue
        if ((person.fingerprints || []).includes(fp)) {
          this.#refreshPersonName(person, name)
          if (isBot && person.isBot !== true) {
            person.isBot = true
            this.save().catch(() => {})
          }
          return { personId: person.id, isOwner: Boolean(person.isOwner), known: true }
        }
      }
    }
    const bound = this.#personByIdentity(id, addr)
    if (bound) {
      this.#refreshPersonName(bound, name)
      if (isBot && bound.isBot !== true) {
        bound.isBot = true
        this.save().catch(() => {})
      }
      return { personId: bound.id, isOwner: Boolean(bound.isOwner), known: true }
    }
    const person = {
      id: `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name: String(name || addr || 'unknown'),
      isOwner: false,
      identities: addr ? [{ adapterId: id, address: addr }] : [],
      fingerprints: fp ? [fp] : [],
      memory: '',
      memories: {},
      longMemory: '',
      lessons: [],
      tags: [],
      memoryVersion: 0,
      ...(isBot ? { isBot: true } : {}),
      createdAt: Date.now(),
    }
    this.state.people[person.id] = person
    this.save().catch(() => {})
    this.ensurePersonDir(person.id).catch(() => {})
    this.audit('person.create', { personId: person.id, adapterId: id, address: addr })
    return { personId: person.id, isOwner: false, known: false }
  }

  /** Bind a second transport identity to an existing person. */
  linkIdentity({ personId, adapterId, address = '' } = {}) {
    const person = this.state.people[personId]
    if (!person) throw new Error(`找不到用户 ${personId}`)
    const id = checkAdapterId(adapterId)
    const addr = String(address || '').trim().toLowerCase()
    person.identities ||= []
    if (!person.identities.some((item) => item.adapterId === id && item.address === addr)) {
      person.identities.push({ adapterId: id, address: addr })
      this.audit('person.link', { personId, adapterId: id, address: addr })
      this.save().catch(() => {})
    }
    return person
  }

  #personByIdentity(adapterId, address) {
    if (!address) return null
    for (const person of Object.values(this.state.people)) {
      if (person.kind === 'group') continue
      if ((person.identities || []).some((item) => item.adapterId === adapterId && item.address === address)) return person
    }
    return null
  }

  /** Make an existing person the owner; every adapter sees the same flag. */
  async setOwner(personId) {
    const person = this.state.people[personId]
    if (!person) throw new Error(`找不到用户 ${personId}`)
    if (person.kind === 'group') throw new Error('群聊不能当主人')
    for (const other of Object.values(this.state.people)) other.isOwner = other === person
    this.state.pairCode = ''
    this.state.pairCodeExpiresAt = 0
    this.audit('owner.set', { personId })
    await this.save()
    this.emitChange('pair', { expiresAt: 0 })
    return person
  }

  /** Forget who the owner is: the next pair command decides again. */
  async clearOwner() {
    for (const person of Object.values(this.state.people)) person.isOwner = false
    this.state.pairCode = ''
    this.state.pairCodeExpiresAt = 0
    this.pairAttempts?.clear?.()
    this.audit('owner.cleared')
    await this.save()
    this.emitChange('pair', { expiresAt: 0 })
    return ''
  }


  /**
   * Fold one person record into another after both sides agreed with a code.
   * The survivor keeps its id (and workspace); identities, memory, model and
   * conversations from the other record move over, and files in the old
   * person directory are copied beside the survivor's files without replacing
   * anything that already exists there.
   */
  async mergePeople({ fromId, toId } = {}) {
    const from = this.state.people[fromId]
    const to = this.state.people[toId]
    if (!from) throw new Error(`找不到用户 ${fromId}`)
    if (!to) throw new Error(`找不到用户 ${toId}`)
    if (fromId === toId) throw new Error('不能和自己合并')
    if (from.kind === 'group' || to.kind === 'group') throw new Error('群聊不能合并')
    to.identities ||= []
    for (const identity of from.identities || []) {
      if (!to.identities.some((item) => item.adapterId === identity.adapterId && item.address === identity.address)) {
        to.identities.push({ ...identity })
      }
    }
    to.fingerprints = [...new Set([...(to.fingerprints || []), ...(from.fingerprints || [])].filter(Boolean))]
    if (from.memory) to.memory = [to.memory, from.memory].filter(Boolean).join('\n')
    if (from.longMemory) to.longMemory = [to.longMemory, from.longMemory].filter(Boolean).join('\n')
    to.memories ||= {}
    for (const [word, line] of Object.entries(from.memories || {})) {
      if (!to.memories[word]) to.memories[word] = line
      else if (to.memories[word] !== line) {
        let key = `${word} (2)`
        let n = 2
        while (to.memories[key] && to.memories[key] !== line) { n += 1; key = `${word} (${n})` }
        if (!to.memories[key]) to.memories[key] = line
      }
    }
    if (Array.isArray(from.lessons) && from.lessons.length) {
      to.lessons = [...(Array.isArray(to.lessons) ? to.lessons : []), ...from.lessons].slice(0, 30)
    }
    to.tags = [...new Set([...(Array.isArray(to.tags) ? to.tags : []), ...(Array.isArray(from.tags) ? from.tags : [])])].slice(0, MAX_PERSON_TAGS)
    if (!to.model && from.model) to.model = from.model
    if (from.isOwner) to.isOwner = true
    if (Number(from.createdAt) && (!Number(to.createdAt) || from.createdAt < to.createdAt)) to.createdAt = from.createdAt
    const toSource = { id: toId, name: String(to.name || toId) }
    const fromSource = { id: fromId, name: String(from.name || fromId) }
    const identityKey = (identity) => `${String(identity?.adapterId || '')}\u0000${String(identity?.address || '')}`
    const fromProfiles = from.mergedProfiles && typeof from.mergedProfiles === 'object' ? from.mergedProfiles : {}
    const claimedIdentities = new Set(Object.values(fromProfiles).flatMap((profile) => (profile?.identities || []).map(identityKey)))
    const claimedFingerprints = new Set(Object.values(fromProfiles).flatMap((profile) => profile?.fingerprints || []))
    const ownIdentities = (Array.isArray(from.identities) ? from.identities : [])
      .filter((identity) => !claimedIdentities.has(identityKey(identity)))
      .map((identity) => ({ ...identity }))
    const ownFingerprints = (Array.isArray(from.fingerprints) ? from.fingerprints : [])
      .filter((fingerprint) => !claimedFingerprints.has(fingerprint))
    const groups = []
    for (const group of Object.values(this.state.people || {})) {
      if (group?.kind !== 'group' || !Array.isArray(group.members)) continue
      for (const member of group.members) {
        if (member?.personId === fromId) groups.push({ groupId: group.id, member: structuredClone(member) })
      }
    }
    const fromProfile = {
      id: fromId,
      name: String(from.name || fromId),
      identities: ownIdentities,
      fingerprints: ownFingerprints,
      groups,
      createdAt: Number(from.createdAt) || 0,
    }
    if (from.isBot) fromProfile.isBot = true
    to.mergedProfiles = to.mergedProfiles && typeof to.mergedProfiles === 'object' ? to.mergedProfiles : {}
    for (const [id, profile] of Object.entries(fromProfiles)) {
      if (id && !to.mergedProfiles[id]) to.mergedProfiles[id] = structuredClone(profile)
    }
    to.mergedProfiles[fromId] = fromProfile
    const merged = []
    const seenSources = new Set([toId])
    for (const item of Array.isArray(to.mergedUsers) ? to.mergedUsers : []) {
      const id = String(item?.id || '')
      if (!id || seenSources.has(id)) continue
      seenSources.add(id)
      merged.push({ id, name: String(item?.name || id) })
    }
    for (const item of [fromSource, ...(Array.isArray(from.mergedUsers) ? from.mergedUsers : [])]) {
      const id = String(item?.id || '')
      if (!id || seenSources.has(id)) continue
      seenSources.add(id)
      merged.push({ id, name: String(item?.name || id) })
    }
    if (merged.length) to.mergedUsers = merged
    const conversations = Object.values(this.state.conversations || {})
    const preserveTo = conversations.filter((conversation) => conversation.personId === toId && !conversation.sourceUser?.id).length > 1
    const preserveFrom = conversations.filter((conversation) => conversation.personId === fromId && !conversation.sourceUser?.id).length > 1
    let moved = 0
    for (const conversation of conversations) {
      if (conversation.personId === toId && !conversation.sourceUser?.id && !preserveTo) {
        conversation.sourceUser = { ...toSource }
      }
      if (conversation.personId !== fromId) continue
      if (!conversation.sourceUser?.id && !preserveFrom) conversation.sourceUser = { ...fromSource }
      conversation.personId = toId
      // The old session lived in the old person's workspace; start the next
      // turn in the survivor's workspace instead of resurrecting a stale cwd.
      if (conversation.agentSessionId) {
        conversation.agentSessionId = null
        conversation.agentTurns = 0
      }
      moved += 1
    }
    for (const group of Object.values(this.state.people)) {
      if (group.kind !== 'group' || !Array.isArray(group.members)) continue
      const seen = new Set()
      const next = []
      for (const member of group.members) {
        if (!member || typeof member !== 'object') continue
        if (member.personId === fromId) member.personId = toId
        if (member.personId) {
          if (seen.has(member.personId)) continue
          seen.add(member.personId)
        }
        next.push(member)
      }
      group.members = next
    }
    const copied = await this.#mergePersonFiles(fromId, toId)
    delete this.state.people[fromId]
    this.audit('person.merge', { fromId, toId, conversations: moved, files: copied })
    await this.save()
    this.emitChange('people', { fromId, toId })
    return to
  }

  #mergedUserIds(person) {
    const ids = new Set()
    for (const item of Array.isArray(person?.mergedUsers) ? person.mergedUsers : []) {
      const id = String(item?.id || '')
      if (id && id !== person.id) ids.add(id)
    }
    for (const id of Object.keys(person?.mergedProfiles || {})) {
      if (id && id !== person.id) ids.add(id)
    }
    for (const conversation of Object.values(this.state.conversations || {})) {
      const id = String(conversation?.sourceUser?.id || '')
      if (conversation?.personId === person?.id && id && id !== person.id) ids.add(id)
    }
    return [...ids]
  }

  mergedUserIds(personOrId) {
    const person = typeof personOrId === 'string' ? this.state.people[personOrId] : personOrId
    return person ? this.#mergedUserIds(person) : []
  }

  /**
   * Detach merged users back into their own records. The survivor keeps its
   * data; each separated user receives a copy of the current memory/tags and
   * workspace, plus the conversations and identities that belonged to it.
   */
  async splitPeople({ personId, fromIds = [] } = {}) {
    const person = this.state.people[personId]
    if (!person) throw new Error(`找不到用户 ${personId}`)
    if (person.kind === 'group') throw new Error('群聊不能分离用户')
    const requested = [...new Set((Array.isArray(fromIds) ? fromIds : [fromIds])
      .map((id) => String(id ?? '').trim())
      .filter(Boolean))]
    if (!requested.length) throw new Error('请选择要分离的用户')
    const known = new Set(this.#mergedUserIds(person))
    for (const id of requested) {
      if (id === personId) throw new Error('不能分离当前主用户')
      if (!known.has(id)) throw new Error(`找不到可分离的合并用户 ${id}`)
      if (this.state.people[id]) throw new Error(`用户 ${id} 已存在，无法分离`)
    }
    const sameIdentity = (a, b) => String(a?.adapterId || '') === String(b?.adapterId || '')
      && String(a?.address || '') === String(b?.address || '')
    const availableIdentities = Array.isArray(person.identities) ? person.identities : []
    const availableFingerprints = new Set(Array.isArray(person.fingerprints) ? person.fingerprints : [])
    const identityKey = (identity) => `${String(identity?.adapterId || '')}\u0000${String(identity?.address || '')}`
    const allMergedIds = this.#mergedUserIds(person)
    const inferIdentities = (id) => {
      const found = []
      for (const conversation of Object.values(this.state.conversations || {})) {
        if (conversation?.personId !== personId || conversation?.sourceUser?.id !== id || conversation.isGroup) continue
        const match = availableIdentities.find((identity) => identity.adapterId === conversation.adapterId
          && String(identity.address || '').toLowerCase() === String(conversation.chatId || '').toLowerCase())
        if (match && !found.some((identity) => sameIdentity(identity, match))) found.push(structuredClone(match))
      }
      return found
    }
    const legacyInferred = new Map()
    const claimed = new Set()
    for (const id of allMergedIds) {
      const raw = person.mergedProfiles?.[id]
      if (Array.isArray(raw?.identities)) {
        for (const identity of raw.identities) {
          if (availableIdentities.some((present) => sameIdentity(present, identity))) claimed.add(identityKey(identity))
        }
        continue
      }
      const inferred = inferIdentities(id)
      legacyInferred.set(id, inferred)
      for (const identity of inferred) claimed.add(identityKey(identity))
    }
    // Very old merges have no provenance. Merge order appends the absorbed
    // identities after the survivor's own ones, so when the count fits, the
    // last slots belong to the merged users in mergedUsers order.
    const orphanLegacy = allMergedIds.filter((id) => !Array.isArray(person.mergedProfiles?.[id]?.identities)
      && !(legacyInferred.get(id) || []).length)
    const remainingIdentities = availableIdentities.filter((identity) => !claimed.has(identityKey(identity)))
    if (orphanLegacy.length && remainingIdentities.length >= orphanLegacy.length + 1) {
      const offset = remainingIdentities.length - orphanLegacy.length
      orphanLegacy.forEach((id, index) => legacyInferred.set(id, [structuredClone(remainingIdentities[offset + index])]))
    }
    const plans = requested.map((id) => {
      const raw = person.mergedProfiles?.[id] && typeof person.mergedProfiles[id] === 'object' ? person.mergedProfiles[id] : {}
      const item = (Array.isArray(person.mergedUsers) ? person.mergedUsers : []).find((entry) => String(entry?.id || '') === id)
      const identities = Array.isArray(raw.identities)
        ? structuredClone(raw.identities).filter((identity) => availableIdentities.some((present) => sameIdentity(present, identity)))
        : structuredClone(legacyInferred.get(id) || [])
      const fingerprints = Array.isArray(raw.fingerprints)
        ? [...new Set(raw.fingerprints.filter((fingerprint) => availableFingerprints.has(fingerprint)))]
        : []
      const groups = Array.isArray(raw.groups) ? structuredClone(raw.groups) : []
      return {
        id,
        name: String(raw.name || item?.name || id),
        identities,
        fingerprints,
        groups,
        createdAt: Number(raw.createdAt) || 0,
        isBot: raw.isBot === true,
      }
    })
    for (const plan of plans) {
      for (const identity of plan.identities) {
        for (const other of Object.values(this.state.people || {})) {
          if (other?.id === personId || other?.kind === 'group') continue
          if ((other.identities || []).some((present) => sameIdentity(present, identity))) {
            throw new Error(`身份 ${identity.adapterId}:${identity.address} 已被其他用户占用，无法分离`)
          }
        }
      }
    }
    const separated = []
    for (const plan of plans) {
      const fresh = {
        id: plan.id,
        name: plan.name,
        isOwner: false,
        identities: structuredClone(plan.identities),
        fingerprints: [...plan.fingerprints],
        memory: String(person.memory || ''),
        longMemory: String(person.longMemory || ''),
        memories: structuredClone(person.memories || {}),
        lessons: structuredClone(Array.isArray(person.lessons) ? person.lessons : []),
        tags: Array.isArray(person.tags) ? [...person.tags] : [],
        mergedUsers: [],
        memoryVersion: Number(person.memoryVersion) || 0,
        createdAt: Number(plan.createdAt) || Date.now(),
      }
      if (plan.isBot) fresh.isBot = true
      if (person.model) fresh.model = person.model
      person.identities = (Array.isArray(person.identities) ? person.identities : [])
        .filter((identity) => !plan.identities.some((item) => sameIdentity(item, identity)))
      person.fingerprints = (Array.isArray(person.fingerprints) ? person.fingerprints : [])
        .filter((fingerprint) => !plan.fingerprints.includes(fingerprint))
      let moved = 0
      for (const conversation of Object.values(this.state.conversations || {})) {
        if (!conversation || conversation.personId !== personId || conversation.isGroup) continue
        const sourceId = String(conversation.sourceUser?.id || '')
        let match = sourceId === plan.id
        if (!match && !sourceId) {
          match = plan.identities.some((identity) => identity.adapterId === conversation.adapterId
            && String(identity.address || '').toLowerCase() === String(conversation.chatId || '').toLowerCase())
        }
        if (!match) continue
        if (!sourceId) conversation.sourceUser = { id: plan.id, name: plan.name }
        conversation.personId = plan.id
        if (conversation.agentSessionId) {
          conversation.agentSessionId = null
          conversation.agentTurns = 0
        }
        moved += 1
      }
      for (const item of plan.groups) {
        const groupId = typeof item === 'string' ? item : item?.groupId
        const group = this.state.people[groupId]
        if (!group || group.kind !== 'group') continue
        group.members ||= []
        if (!group.members.some((member) => member?.personId === plan.id)) {
          const member = item?.member && typeof item.member === 'object'
            ? { ...structuredClone(item.member), personId: plan.id }
            : { personId: plan.id, externalId: null, name: plan.name, address: '' }
          group.members.push(member)
        }
      }
      this.state.people[plan.id] = fresh
      person.mergedUsers = (Array.isArray(person.mergedUsers) ? person.mergedUsers : [])
        .filter((item) => String(item?.id || '') !== plan.id)
      if (person.mergedProfiles) delete person.mergedProfiles[plan.id]
      await this.ensurePersonDir(plan.id)
      const files = await this.#mergePersonFiles(personId, plan.id)
      separated.push({ id: plan.id, name: plan.name, identities: plan.identities.length, conversations: moved, files })
      this.audit('person.split', { personId, separatedId: plan.id, name: plan.name, conversations: moved, files })
    }
    await this.save()
    this.emitChange('people', { personId, separated: separated.map((item) => item.id) })
    return { person, separated }
  }

  /**
   * Delete a user's transport contacts, optionally together with their kernel
   * record. Both paths require an explicit confirmation from the caller.
   */
  async deletePerson({ personId, scope = 'all', confirm = false, memberId = null, mergeScope = '' } = {}) {
    if (confirm !== true) throw new Error('删除用户需要二次确认')
    if (scope !== 'adapter' && scope !== 'all') throw new Error('删除范围只能是 adapter 或 all')
    const person = this.state.people[personId]
    if (!person) throw new Error(`找不到用户 ${personId}`)
    if (person.kind === 'group') return this.#deleteGroup(person, scope)

    const mergedIds = this.#mergedUserIds(person)
    if (mergedIds.length) {
      const chosen = String(memberId ?? '').trim()
      if (chosen) {
        if (chosen !== personId && !mergedIds.includes(chosen)) throw new Error(`找不到合并用户 ${chosen}`)
        if (chosen === personId) {
          const others = mergedIds.filter((id) => id !== personId)
          if (others.length) await this.splitPeople({ personId, fromIds: others })
        } else {
          await this.splitPeople({ personId, fromIds: [chosen] })
          return this.deletePerson({ personId: chosen, scope, confirm: true })
        }
      } else if (mergeScope !== 'group') {
        throw new Error('这是合并用户组，请选择删除其中一个用户，或者删除整个合并用户组')
      }
    }

    const byAdapter = new Map()
    for (const identity of Array.isArray(person.identities) ? person.identities : []) {
      const adapterId = String(identity?.adapterId || '').trim()
      if (!adapterId) continue
      if (!byAdapter.has(adapterId)) byAdapter.set(adapterId, [])
      byAdapter.get(adapterId).push({ ...identity, adapterId })
    }
    const adapters = []
    for (const [adapterId, identities] of byAdapter) {
      const record = this.adapters.get(adapterId)
      if (!record) {
        adapters.push({ adapterId, status: 'unavailable', deleted: 0, missing: 0 })
        continue
      }
      const adapter = record.adapter
      if (typeof adapter?.deleteUser !== 'function') {
        adapters.push({ adapterId, status: 'unsupported', deleted: 0, missing: 0 })
        continue
      }
      try {
        const outcome = await adapter.deleteUser({
          personId: person.id,
          name: person.name || '',
          identities,
          fingerprints: Array.isArray(person.fingerprints) ? person.fingerprints.slice() : [],
        })
        const deleted = Math.max(0, Number(outcome?.deleted) || 0)
        const missing = Math.max(0, Number(outcome?.missing) || 0)
        const error = outcome?.error ? String(outcome.error) : ''
        const status = error ? 'failed' : deleted > 0 && missing > 0 ? 'partial' : deleted > 0 ? 'deleted' : 'missing'
        adapters.push({
          adapterId,
          status,
          deleted,
          missing,
          ...(error ? { error } : {}),
        })
      } catch (error) {
        adapters.push({ adapterId, status: 'failed', deleted: 0, missing: 0, error: String(error?.message || error) })
      }
    }

    let trashId = null
    if (scope === 'all') {
      const names = (Array.isArray(person.mergedUsers) ? person.mergedUsers : [])
        .map((item) => String(item?.name || item?.id || '')).filter(Boolean)
      const label = `${person.name || personId}${names.length ? `（含 ${names.join('、')}）` : ''}`
      const meta = await addTrashEntry(this, {
        kind: 'person',
        label,
        payload: buildPersonTrashPayload(this, personId),
        dir: this.personDir(personId),
      })
      trashId = meta.id
    }
    const kernel = {
      deleted: false,
      conversations: 0,
      schedules: 0,
      groupMembers: 0,
      drafts: 0,
      ownerCleared: false,
      dirDeleted: false,
    }
    if (scope === 'all') {
      const keys = new Set(
        Object.entries(this.state.conversations || {})
          .filter(([, conversation]) => conversation?.personId === personId)
          .map(([key]) => key),
      )
      for (const key of keys) delete this.state.conversations[key]
      kernel.conversations = keys.size
      const beforeSchedules = (this.state.schedules || []).length
      this.state.schedules = (this.state.schedules || []).filter((entry) => !keys.has(entry.conversationKey))
      kernel.schedules = beforeSchedules - this.state.schedules.length
      for (const other of Object.values(this.state.people)) {
        if (other.kind === 'group' && Array.isArray(other.members)) {
          const before = other.members.length
          other.members = other.members.filter((member) => member?.personId !== personId)
          kernel.groupMembers += before - other.members.length
        }
      }
      for (const conversation of Object.values(this.state.conversations || {})) {
        if (conversation.lastSenderPersonId === personId) conversation.lastSenderPersonId = null
      }
      if (this.state.evolve && typeof this.state.evolve === 'object') {
        delete this.state.evolve.byPerson?.[personId]
        delete this.state.evolve.counters?.[personId]
        for (const [id, draft] of Object.entries(this.state.evolve.drafts || {})) {
          if (draft?.sourcePersonId === personId) {
            delete this.state.evolve.drafts[id]
            kernel.drafts += 1
          }
        }
      }
      for (const [key, entry] of Object.entries(this.state.mergeCodes || {})) {
        if (key === personId || entry?.personId === personId) delete this.state.mergeCodes[key]
      }
      this.pairAttempts?.delete?.(personId)
      if (person.isOwner) {
        for (const other of Object.values(this.state.people)) other.isOwner = false
        this.state.pairCode = ''
        this.state.pairCodeExpiresAt = 0
        kernel.ownerCleared = true
      }
      delete this.state.people[personId]
      kernel.deleted = true
      this.audit('person.delete', {
        personId,
        name: person.name || '',
        scope,
        adapters,
        conversations: kernel.conversations,
        schedules: kernel.schedules,
        trashId,
      })
      await this.save()
      kernel.dirDeleted = !fs.existsSync(this.personDir(personId))
      if (!kernel.dirDeleted) this.audit('person.delete_dir_failed', { personId, trashId })
      this.emitChange('people', { personId, deleted: true })
      if (kernel.ownerCleared) this.emitChange('pair', { expiresAt: 0 })
    } else {
      this.audit('person.delete_adapters', { personId, name: person.name || '', adapters })
    }

    const result = {
      personId,
      name: person.name || '',
      scope,
      adapters,
      trashId,
      kernel,
    }
    result.summary = deletePersonSummary(result)
    return result
  }

  async #deleteGroup(person, scope = 'all') {
    if (scope !== 'all') throw new Error('群聊没有适配器联系人可删')
    const trash = await addTrashEntry(this, {
      kind: 'group',
      label: String(person.name || person.id),
      payload: buildPersonTrashPayload(this, person.id),
      dir: this.personDir(person.id),
    })
    const keys = new Set(
      Object.entries(this.state.conversations || {})
        .filter(([, conversation]) => conversation?.personId === person.id)
        .map(([key]) => key),
    )
    for (const key of keys) delete this.state.conversations[key]
    const beforeSchedules = (this.state.schedules || []).length
    this.state.schedules = (this.state.schedules || []).filter((entry) => !keys.has(entry.conversationKey))
    const schedules = beforeSchedules - this.state.schedules.length
    for (const conversation of Object.values(this.state.conversations || {})) {
      if (conversation.lastSenderPersonId === person.id) conversation.lastSenderPersonId = null
    }
    if (this.state.evolve && typeof this.state.evolve === 'object') {
      delete this.state.evolve.byPerson?.[person.id]
      delete this.state.evolve.counters?.[person.id]
      for (const [id, draft] of Object.entries(this.state.evolve.drafts || {})) {
        if (draft?.sourcePersonId === person.id) delete this.state.evolve.drafts[id]
      }
    }
    delete this.state.people[person.id]
    this.audit('group.delete', {
      personId: person.id,
      name: person.name || '',
      adapterId: person.adapterId || '',
      groupKey: person.groupKey || '',
      conversations: keys.size,
      schedules,
      trashId: trash.id,
    })
    await this.save()
    const kernel = {
      deleted: true,
      conversations: keys.size,
      schedules,
      groupMembers: 0,
      drafts: 0,
      ownerCleared: false,
      dirDeleted: !fs.existsSync(this.personDir(person.id)),
    }
    if (!kernel.dirDeleted) this.audit('group.delete_dir_failed', { personId: person.id, trashId: trash.id })
    this.emitChange('people', { personId: person.id, deleted: true })
    const result = {
      personId: person.id,
      name: person.name || '',
      kind: 'group',
      scope: 'all',
      adapters: [],
      kernel,
    }
    result.summary = deletePersonSummary(result)
    return result
  }

  async #mergePersonFiles(fromId, toId) {
    const root = path.join(this.root, 'people')
    const fromDir = path.join(root, fromId)
    const toDir = path.join(root, toId)
    let copied = 0
    const walk = async (source, target) => {
      let entries
      try { entries = await fsp.readdir(source, { withFileTypes: true }) } catch { return }
      await fsp.mkdir(target, { recursive: true })
      for (const entry of entries) {
        const src = path.join(source, entry.name)
        if (entry.isDirectory()) {
          await walk(src, path.join(target, entry.name))
          continue
        }
        if (!entry.isFile()) continue
        let dest = path.join(target, entry.name)
        if (fs.existsSync(dest)) {
          const ext = path.extname(entry.name)
          const base = entry.name.slice(0, entry.name.length - ext.length)
          let n = 2
          while (fs.existsSync(dest)) dest = path.join(target, `${base}-merged-${n++}${ext}`)
        }
        await fsp.copyFile(src, dest).catch(() => {})
        copied += 1
      }
    }
    await walk(fromDir, toDir)
    return copied
  }

  /**
   * The host owns session titles; the plugin only asks for a refresh. Set in
   * index.js where the plugin ctx (and its sessionTitle service) is in hand.
   */
  /** Attach a live session to its person workspace (set in index.js). */
  ensureSessionWorkspace(sessionId, personId) {
    if (typeof this.workspaceHook !== 'function' || !sessionId || !personId) return false
    const key = `${personId}:${sessionId}`
    const last = this.workspaceAttachedAt?.get?.(key) || 0
    if (Date.now() - last < 60_000) return true
    this.workspaceAttachedAt ||= new Map()
    this.workspaceAttachedAt.set(key, Date.now())
    try {
      Promise.resolve(this.workspaceHook(String(sessionId), personId)).catch(() => {})
      return true
    } catch {
      return false
    }
  }

  refreshSessionTitle(sessionId, options = {}) {
    if (typeof this.sessionTitleHook !== 'function') return false
    try {
      return this.sessionTitleHook(String(sessionId || ''), options) === true
    } catch {
      return false
    }
  }

  refreshWorkspaceTitle(personId) {
    if (typeof this.workspaceTitleHook !== 'function' || !personId) return false
    try {
      Promise.resolve(this.workspaceTitleHook(String(personId))).catch(() => {})
      return true
    } catch {
      return false
    }
  }

  /** Quiet hours from settings ("HH:MM" strings; empty or invalid = off). */
  inQuietHours(at = new Date()) {
    const start = String(this.setting('quietStart') || '').trim()
    const end = String(this.setting('quietEnd') || '').trim()
    if (!/^\d{1,2}:\d{2}$/.test(start) || !/^\d{1,2}:\d{2}$/.test(end)) return false
    const toMinutes = (text) => {
      const [hours, minutes] = text.split(':').map(Number)
      return (hours % 24) * 60 + (minutes % 60)
    }
    const now = at.getHours() * 60 + at.getMinutes()
    const from = toMinutes(start)
    const to = toMinutes(end)
    if (from === to) return false
    return from < to ? now >= from && now < to : now >= from || now < to
  }

  ownerPerson() {
    return Object.values(this.state.people).find((person) => person.isOwner) || null
  }

  /**
   * Bind a human as the owner: the transport gave us an address (and maybe a
   * fingerprint); whoever matches is promoted, everyone else stays a friend.
   */
  bindOwner({ adapterId = null, address = '', fingerprint = null, name = '' } = {}) {
    // Never default to one transport by name: the first attached adapter is as
    // good an answer as any, and a deployment with two transports must say.
    const first = this.adapters.keys().next().value
    const id = checkAdapterId(adapterId || first)
    const addr = String(address || '').trim().toLowerCase()
    const fp = canonicalFingerprint(fingerprint)
    let person = null
    if (addr || fp) {
      const resolved = this.resolvePerson({ adapterId: id, address: addr, name, fingerprint: fp })
      person = this.state.people[resolved.personId]
    }
    if (!person) throw new Error('要给主人一个地址或指纹')
    for (const other of Object.values(this.state.people)) {
      if (other !== person || other.kind === 'group') other.isOwner = false
    }
    person.isOwner = true
    if (fp) {
      person.fingerprints ||= []
      if (!person.fingerprints.includes(fp)) person.fingerprints.push(fp)
    }
    this.audit('owner.bind', { personId: person.id, address: addr, fingerprint: fp })
    this.save().catch(() => {})
    return person
  }

  person(personId) {
    return this.state.people[personId] || null
  }

  /** Workspace of one person: the cwd every subagent for them runs in. */
  personDir(personId) {
    return path.join(this.root, 'people', String(personId))
  }

  /** Shared read-only toolbox; the legacy config may still point it elsewhere. */
  toolsDir() {
    const configured = String(this.config?.friendToolsDir || '').trim()
    if (!configured) return path.join(this.root, 'tools')
    return path.isAbsolute(configured) ? configured : path.resolve(this.root, configured)
  }

  /** DSH/shared skill directories that friends may read but never write. */
  skillReadDirs() {
    return skillReadRoots()
  }

  /**
   * Attachments arrive as paths the transport wrote somewhere temporary; the
   * core copies them into the sender's own workspace so the transcript and the
   * subagent keep working after the transport cleans up.
   */
  async landAttachments(message = {}, personId = null) {
    const items = Array.isArray(message.attachments) ? message.attachments : []
    if (!items.length || !personId) return items
    const dir = path.join(this.personDir(personId), 'workspace', 'inbox')
    await fsp.mkdir(dir, { recursive: true })
    const landed = []
    for (const item of items) {
      const source = String(item?.path || '')
      if (!source || !fs.existsSync(source)) {
        landed.push(item)
        continue
      }
      const name = path.basename(item?.name || source)
      const target = path.join(dir, name)
      let copied = path.resolve(source) === path.resolve(target)
      if (!copied) {
        try {
          await fsp.copyFile(source, target)
          copied = true
        } catch {}
      }
      if (copied && item?.removeAfterLand === true) {
        await fsp.unlink(source).catch(() => {})
      }
      const kept = { ...item }
      delete kept.removeAfterLand
      landed.push({ ...kept, path: target, name })
      this.audit('attachment.land', { personId, name, size: item?.size ?? null })
    }
    return landed
  }

  // ── prompt files ────────────────────────────────────────────────────────

  promptPath(name) {
    return path.join(this.root, 'prompts', `${String(name).replace(/[^a-z0-9_-]/gi, '')}.md`)
  }

  async readPrompt(name) {
    return fsp.readFile(this.promptPath(name), 'utf8').catch(() => '')
  }

  async writePrompt(name, text) {
    await fsp.mkdir(path.join(this.root, 'prompts'), { recursive: true })
    await fsp.writeFile(this.promptPath(name), String(text ?? ''))
    this.audit('prompt.write', { name, chars: String(text ?? '').length })
    return this.promptPath(name)
  }

  async ensurePersonDir(personId) {
    const dir = this.personDir(personId)
    await fsp.mkdir(path.join(dir, 'workspace'), { recursive: true })
    await fsp.mkdir(path.join(dir, 'memory'), { recursive: true })
    return dir
  }

  // ── status ───────────────────────────────────────────────────────────────

  /** Default chat model for everyone; empty means the deployment default. */
  defaultSelection() {
    const provider = String(this.setting('chatProvider') || '').trim()
    const model = String(this.setting('chatModel') || '').trim()
    if (provider && model) {
      const effort = String(this.setting('chatEffort') || '').trim()
      return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
    }
    try {
      const live = serviceOf(this.ctx, 'agentDefaultModel')?.currentSelection?.()
      if (live?.provider && live?.model) {
        return {
          provider: String(live.provider),
          model: String(live.model),
          ...(live.reasoningEffort ? { reasoningEffort: String(live.reasoningEffort) } : {}),
        }
      }
    } catch {}
    return null
  }

  /** First candidate the host can resolve, else the first catalog model. */
  async #usableSelection(candidates) {
    // A pinned utility model can outlive the provider it names (for example a
    // migrated profile with no DeepSeek login); fall back to the host's model
    // rather than failing translation/judging outright.
    let llm = null
    try { llm = serviceOf(this.ctx, 'llm') } catch {}
    let registered = null
    try {
      const providers = llm?.listProviders?.()
      if (Array.isArray(providers)) registered = new Set(providers.map((provider) => provider.id))
    } catch {}
    const usable = async (candidate) => {
      if (!candidate?.provider || !candidate?.model) return false
      if (registered && !registered.has(candidate.provider)) return false
      try {
        const models = await llm?.listModels?.(candidate.provider)
        if (Array.isArray(models) && models.length && !models.some((model) => model.id === candidate.model)) return false
      } catch {}
      return true
    }
    const seen = new Set()
    for (const candidate of candidates) {
      const key = `${candidate.provider}\u0000${candidate.model}`
      if (seen.has(key)) continue
      seen.add(key)
      if (await usable(candidate)) return candidate
    }
    try {
      const catalog = await this.modelCatalog()
      for (const group of catalog.groups || []) {
        for (const model of group.models || []) {
          const candidate = { provider: group.id, model: model.id }
          const key = `${candidate.provider}\u0000${candidate.model}`
          if (seen.has(key)) continue
          seen.add(key)
          if (await usable(candidate)) return candidate
        }
      }
    } catch {}
    return null
  }

  /**
   * Model used by our own background calls (translation, judge): the pinned
   * utility model, else the chat model, else whatever the host offers.
   */
  async resolveUtilitySelection() {
    const candidates = []
    const explicit = this.utilitySelection()
    if (explicit) candidates.push(explicit)
    const chat = this.defaultSelection()
    if (chat) candidates.push(chat)
    return this.#usableSelection(candidates)
  }

  /**
   * Model for the plugin's own judgements (memory compression, titles, topic
   * checks). Empty means "same as the chat model" — see `utilityFor`.
   */
  utilitySelection() {
    const provider = String(this.setting('utilityProvider') || '').trim()
    const model = String(this.setting('utilityModel') || '').trim()
    if (!provider || !model) return null
    const effort = String(this.setting('utilityEffort') || '').trim()
    return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
  }

  /** The judgement model, falling back to the chat model. */
  utilityFor(chatSelection) {
    return this.utilitySelection() || chatSelection || null
  }

  /** Pin (or clear) the judgement model; `null` falls back to the chat model. */
  async setUtility(selection) {
    const provider = String(selection?.provider || '').trim()
    const model = String(selection?.model || '').trim()
    if (provider && !model) throw new Error('模型不合法')
    await this.saveSettings({
      utilityProvider: provider,
      utilityModel: model,
      utilityEffort: String(selection?.reasoningEffort || ''),
    })
    this.audit('model.utility', { provider, model })
    return this.utilitySelection()
  }

  /** Lowest usable reasoning effort for the first-stage group filter. */
  async lowestReasoningEffort(provider, model) {
    let llm = null
    try { llm = serviceOf(this.ctx, 'llm') } catch {}
    let info = null
    try { info = await llm?.resolveModelInfo?.(provider, model) } catch {}
    const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : []
    if (!efforts.length) return ''
    const low = efforts.find((effort) => String(effort?.id || '').toLowerCase() === 'low')
    if (low) return String(low.id)
    const notOff = efforts.find((effort) => String(effort?.id || '').toLowerCase() !== 'off')
    return String((notOff || efforts[0])?.id || '')
  }

  /** First-stage group filter model; empty means the default chat model. */
  prefilterSelection() {
    const provider = String(this.setting('prefilterProvider') || '').trim()
    const model = String(this.setting('prefilterModel') || '').trim()
    if (!provider || !model) return null
    const effort = String(this.setting('prefilterEffort') || '').trim()
    return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
  }

  /** The filter model, falling back to the chat model and pinning a low effort. */
  async resolvePrefilterSelection() {
    const explicit = this.prefilterSelection()
    const chat = this.defaultSelection()
    const candidates = []
    if (explicit) candidates.push(explicit)
    if (chat) candidates.push({ provider: chat.provider, model: chat.model })
    const chosen = await this.#usableSelection(candidates)
    if (!chosen) return null
    const pinned = explicit && explicit.provider === chosen.provider && explicit.model === chosen.model
    let effort = pinned ? String(explicit.reasoningEffort || '').trim() : ''
    if (!effort) effort = await this.lowestReasoningEffort(chosen.provider, chosen.model)
    return { ...chosen, ...(effort ? { reasoningEffort: effort } : {}) }
  }

  /** Pin (or clear) the first-stage filter model; `null` falls back to the chat model. */
  async setPrefilter(selection) {
    const provider = String(selection?.provider || '').trim()
    const model = String(selection?.model || '').trim()
    if (provider && !model) throw new Error('模型不合法')
    await this.saveSettings({
      prefilterProvider: provider,
      prefilterModel: model,
      prefilterEffort: String(selection?.reasoningEffort || ''),
    })
    this.audit('model.prefilter', { provider, model })
    return this.prefilterSelection()
  }

  /** Every conversation uses the global chat model selection. */
  selectionFor(_person) {
    return this.defaultSelection()
  }

  /** Provider/model/effort catalog from the Host LLM registry (30s cache). */
  async modelCatalog() {
    const now = Date.now()
    if (this._catalog && now - this._catalog.at < 30_000) return this._catalog.value
    const { serviceOf } = await import('./agent-bridge.js')
    const value = { groups: [], failures: [] }
    try {
      const llm = serviceOf(this.ctx, 'llm')
      if (!llm?.listProviders) throw new Error('llm 服务不可用')
      for (const provider of llm.listProviders()) {
        try {
          const models = await llm.listModels(provider.id)
          const entries = []
          for (const model of models) {
            let reasoning
            try {
              const info = await llm.resolveModelInfo(provider.id, model.id)
              if (info?.reasoning) {
                reasoning = {
                  efforts: (info.reasoning.efforts || []).map((effort) => ({ id: effort.id, name: effort.name })),
                  ...(info.reasoning.defaultEffort ? { defaultEffort: info.reasoning.defaultEffort } : {}),
                }
              }
            } catch {}
            entries.push({ id: model.id, name: model.name, ...(reasoning ? { reasoning } : {}) })
          }
          if (entries.length) value.groups.push({ id: provider.id, name: provider.name || provider.id, models: entries })
        } catch (error) {
          value.failures.push({ id: provider.id, message: String(error?.message || error) })
        }
      }
    } catch (error) {
      value.failures.push({ id: 'llm', message: String(error?.message || error) })
    }
    this._catalog = { at: now, value }
    return value
  }

  agentPresetRegistry() {
    return this.agentPresetService || serviceOf(this.ctx, 'agentPresets') || null
  }

  /** DSH's live permission catalog, including Auto only while it is available. */
  permissionCatalog() {
    try {
      const service = serviceOf(this.ctx, 'permissionPresets')
      const catalog = service?.catalog?.()
      if (catalog && Array.isArray(catalog.options)) return catalog
    } catch {}
    return null
  }

  /** Permission presets Ouk may pin into a session, in DSH catalog order. */
  permissionOptions() {
    return permissionOptionsFromCatalog(this.permissionCatalog())
  }

  /** DSH Agent presets the conversation model can mount, matching DSH IM's choices. */
  async agentPresetChoices() {
    const registry = this.agentPresetRegistry()
    if (!registry?.list) return { available: false, options: [], error: 'DSH Agent 预设服务不可用' }
    try {
      const rows = await registry.list()
      return {
        available: true,
        options: (Array.isArray(rows) ? rows : [])
          .filter((row) => row && row.broken === undefined)
          .map((row) => ({ id: String(row.id), name: presetDisplayName(row.id, row.name) })),
      }
    } catch (error) {
      return { available: false, options: [], error: String(error?.message || error) }
    }
  }

  async agentPresetPrompt(id) {
    const preset = String(id || '').trim()
    if (!preset) return ''
    if (this.agentPresetPromptCache.has(preset)) return this.agentPresetPromptCache.get(preset)
    const registry = this.agentPresetRegistry()
    if (typeof registry?.readDocument !== 'function') return ''
    try {
      const document = await registry.readDocument(preset)
      const prompt = presetPersonaPrompt(document?.content || '')
      this.agentPresetPromptCache.set(preset, prompt)
      return prompt
    } catch {
      return ''
    }
  }

  status() {
    const people = Object.values(this.state.people || {}).filter((person) => person?.kind !== 'group')
    const groups = Object.values(this.state.people || {}).filter((person) => person?.kind === 'group')
    return {
      running: this.running,
      root: this.root,
      adapters: [...this.adapters.values()].map((record) => ({ ...record.status })),
      people: people.length,
      groups: groups.length,
      conversations: Object.keys(this.state.conversations).length,
    }
  }

  statusText() {
    const adapters = [...this.adapters.values()]
    const allPeople = Object.values(this.state.people)
    const people = allPeople.filter((person) => person?.kind !== 'group')
    const groups = allPeople.filter((person) => person?.kind === 'group')
    const owner = people.find((person) => person.isOwner)
    const lines = [
      `Ouk core：${!this.running ? '已停止' : this.enabled ? '运行中' : '已关闭（内核开关）：适配器已暂停'}`,
      `数据：${this.root}`,
      `适配器：${adapters.length ? adapters.map((r) => `${r.id}(${r.state}${r.adapter.addr ? ` ${r.adapter.addr}` : ''})`).join('、') : '无（只装内核）'}`,
      `用户：${people.length} 个，群聊 ${groups.length} 个，会话 ${Object.keys(this.state.conversations).length} 个`,
      `主人：${owner ? `${owner.name || owner.id}（${(owner.identities || []).map((item) => item.address).join(' / ')}）` : '未绑定'}`,
    ]
    return lines.join('\n')
  }
}
