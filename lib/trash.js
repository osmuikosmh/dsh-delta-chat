import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

import { memoryItems, setMemoryItems } from './memory-ops.js'
import { GLOBAL_KNOWLEDGE_ID, knowledgePerson, saveKnowledgePerson } from './knowledge.js'

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_RETENTION_DAYS = 7
const MAX_RETENTION_DAYS = 365

const clone = (value) => value === undefined ? undefined : structuredClone(value)

function trashRoot(core) {
  return path.join(core.root, 'trash')
}

function entryDir(core, id) {
  return path.join(trashRoot(core), String(id))
}

export function ensureTrash(core) {
  if (!Array.isArray(core.state.trash)) core.state.trash = []
  return core.state.trash
}

export function trashRetentionDays(core) {
  const raw = Number(core.setting?.('trashRetentionDays'))
  if (!Number.isFinite(raw)) return DEFAULT_RETENTION_DAYS
  return Math.min(MAX_RETENTION_DAYS, Math.max(1, Math.floor(raw)))
}

/** Metadata for the settings page, newest first; payloads stay on disk. */
export function listTrash(core, { now = Date.now() } = {}) {
  const days = trashRetentionDays(core)
  return ensureTrash(core)
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      label: String(entry.label || ''),
      deletedAt: Number(entry.deletedAt) || 0,
      expiresAt: (Number(entry.deletedAt) || 0) + days * DAY_MS,
      daysLeft: Math.max(0, Math.ceil(((Number(entry.deletedAt) || 0) + days * DAY_MS - now) / DAY_MS)),
    }))
    .sort((a, b) => b.deletedAt - a.deletedAt)
}

async function writeEntry(core, entry) {
  const dir = entryDir(core, entry.id)
  await fsp.mkdir(dir, { recursive: true })
  await fsp.writeFile(path.join(dir, 'entry.json'), JSON.stringify(entry, null, 2))
}

export async function readTrashEntry(core, id) {
  try {
    return JSON.parse(await fsp.readFile(path.join(entryDir(core, id), 'entry.json'), 'utf8'))
  } catch {
    return null
  }
}

async function removeEntryDir(core, id) {
  await fsp.rm(entryDir(core, id), { recursive: true, force: true })
}

/**
 * Record a deleted value and (for a person/group) move its directory into the
 * trash folder. The caller still saves state afterwards.
 */
export async function addTrashEntry(core, { kind, label, payload, dir = null, now = Date.now() } = {}) {
  const id = `t-${now.toString(36)}-${randomUUID().slice(0, 8)}`
  const entry = { id, kind, label: String(label || ''), deletedAt: now, payload }
  await writeEntry(core, entry)
  let moved = false
  if (dir && fs.existsSync(dir)) {
    const target = path.join(entryDir(core, id), 'data')
    try {
      await fsp.rename(dir, target)
      moved = true
    } catch {
      try {
        await fsp.cp(dir, target, { recursive: true, force: false })
        await fsp.rm(dir, { recursive: true, force: true })
        moved = true
      } catch {
        await removeEntryDir(core, id)
        throw new Error('无法把数据移入回收站，删除已取消')
      }
    }
  }
  ensureTrash(core).push({ id, kind, label: entry.label, deletedAt: now })
  return { id, moved }
}

/** Snapshot everything that belongs to one person/group before it is removed. */
export function buildPersonTrashPayload(core, personId) {
  const state = core.state
  const person = state.people?.[personId]
  if (!person) return null
  const conversations = Object.entries(state.conversations || {})
    .filter(([, conversation]) => conversation?.personId === personId)
    .map(([key, conversation]) => ({ key, conversation: clone(conversation) }))
  const keys = new Set(conversations.map((item) => item.key))
  const schedules = (state.schedules || []).filter((entry) => keys.has(entry.conversationKey)).map(clone)
  const evolve = {
    byPerson: clone(state.evolve?.byPerson?.[personId]),
    counters: clone(state.evolve?.counters?.[personId]),
    drafts: Object.fromEntries(Object.entries(state.evolve?.drafts || {})
      .filter(([, draft]) => draft?.sourcePersonId === personId)
      .map(([id, draft]) => [id, clone(draft)])),
  }
  const groupMembers = Object.values(state.people || {})
    .filter((other) => other?.kind === 'group' && Array.isArray(other.members))
    .flatMap((group) => group.members
      .filter((member) => member?.personId === personId)
      .map((member) => ({ groupId: group.id, member: clone(member) })))
  const mergeCodes = Object.entries(state.mergeCodes || {})
    .filter(([key, entry]) => key === personId || entry?.personId === personId)
    .map(([key, entry]) => ({ key, entry: clone(entry) }))
  return { person: clone(person), conversations, schedules, evolve, groupMembers, mergeCodes }
}

async function moveDirIntoPlace(source, target) {
  if (!fs.existsSync(source) || fs.existsSync(target)) return false
  await fsp.mkdir(path.dirname(target), { recursive: true })
  try {
    await fsp.rename(source, target)
    return true
  } catch {
    try {
      await fsp.cp(source, target, { recursive: true, force: false })
      await fsp.rm(source, { recursive: true, force: true })
      return true
    } catch {
      return false
    }
  }
}

function sameIdentity(a, b) {
  return String(a?.adapterId || '') === String(b?.adapterId || '') && String(a?.address || '') === String(b?.address || '')
}

async function restorePerson(core, id, entry, payload) {
  const state = core.state
  const person = payload.person
  if (!person?.id) throw new Error('回收站记录损坏，无法恢复用户')
  if (state.people?.[person.id]) throw new Error(`用户 ${person.id} 已存在，无法恢复`)
  for (const other of Object.values(state.people || {})) {
    for (const identity of person.identities || []) {
      if ((other.identities || []).some((item) => sameIdentity(item, identity))) {
        throw new Error(`身份 ${identity.adapterId}:${identity.address} 已被其他用户占用，无法恢复`)
      }
    }
  }
  for (const item of payload.conversations || []) {
    if (state.conversations?.[item.key]) throw new Error(`会话 ${item.key} 已被占用，无法恢复`)
  }
  const dataDir = path.join(entryDir(core, id), 'data')
  const targetDir = core.personDir(person.id)
  if (fs.existsSync(dataDir)) {
    if (fs.existsSync(targetDir)) throw new Error('原用户目录已存在，无法恢复')
    if (!(await moveDirIntoPlace(dataDir, targetDir))) throw new Error('恢复用户目录失败')
  }
  if (person.isOwner) {
    for (const other of Object.values(state.people || {})) other.isOwner = false
    state.pairCode = ''
    state.pairCodeExpiresAt = 0
  }
  state.people ||= {}
  state.people[person.id] = clone(person)
  state.conversations ||= {}
  for (const item of payload.conversations || []) state.conversations[item.key] = clone(item.conversation)
  state.schedules ||= []
  for (const schedule of payload.schedules || []) {
    if (!state.schedules.some((item) => item.id === schedule.id)) state.schedules.push(clone(schedule))
  }
  state.evolve ||= { byPerson: {}, counters: {}, drafts: {} }
  state.evolve.byPerson ||= {}
  state.evolve.counters ||= {}
  state.evolve.drafts ||= {}
  if (payload.evolve?.byPerson !== undefined) state.evolve.byPerson[person.id] = clone(payload.evolve.byPerson)
  if (payload.evolve?.counters !== undefined) state.evolve.counters[person.id] = clone(payload.evolve.counters)
  for (const [draftId, draft] of Object.entries(payload.evolve?.drafts || {})) {
    if (!state.evolve.drafts[draftId]) state.evolve.drafts[draftId] = clone(draft)
  }
  state.people ||= {}
  for (const item of payload.groupMembers || []) {
    const group = state.people[item.groupId]
    if (!group || group.kind !== 'group') continue
    group.members ||= []
    if (!group.members.some((member) => member?.personId === person.id)) group.members.push(clone(item.member))
  }
  state.mergeCodes ||= {}
  for (const item of payload.mergeCodes || []) {
    if (!state.mergeCodes[item.key]) state.mergeCodes[item.key] = clone(item.entry)
  }
}

function restoreMemory(core, payload) {
  const state = core.state
  const personId = String(payload.personId || '')
  const person = personId === GLOBAL_KNOWLEDGE_ID ? knowledgePerson(state) : state.people?.[personId]
  if (!person) throw new Error('原用户不存在，无法恢复记忆')
  const item = clone(payload.item)
  if (!item) throw new Error('回收站记录损坏，无法恢复记忆')
  const items = memoryItems(person)
  if (!items.some((entry) => String(entry.id) === String(item.id))) {
    items.push(item)
    setMemoryItems(person, items)
    person.memoryVersion = (Number(person.memoryVersion) || 0) + 1
    if (personId === GLOBAL_KNOWLEDGE_ID) saveKnowledgePerson(state, person)
  }
}

function restoreHistory(core, payload) {
  const conversation = core.state.conversations?.[payload.conversationKey]
  if (!conversation) throw new Error('原会话不存在，无法恢复原文')
  const entry = clone(payload.entry)
  if (!entry) throw new Error('回收站记录损坏，无法恢复原文')
  conversation.history ||= []
  const duplicate = conversation.history.some((row) => (entry.id !== undefined && row.id === entry.id)
    || (entry.seq !== undefined && row.seq === entry.seq))
  if (!duplicate) {
    const at = Number.isInteger(payload.index) ? Math.max(0, Math.min(payload.index, conversation.history.length)) : conversation.history.length
    conversation.history.splice(at, 0, entry)
    conversation.historySeq = Math.max(Number(conversation.historySeq) || 0, ...conversation.history.map((row) => Number(row.seq) || 0))
  }
}

function restoreSchedule(core, payload) {
  const entry = clone(payload.entry)
  if (!entry) throw new Error('回收站记录损坏，无法恢复日程')
  if (!core.state.conversations?.[entry.conversationKey]) throw new Error('原会话不存在，无法恢复日程')
  core.state.schedules ||= []
  if (!core.state.schedules.some((item) => item.id === entry.id)) core.state.schedules.push(entry)
}

export async function restoreTrashEntry(core, id) {
  const entry = await readTrashEntry(core, id)
  if (!entry) throw new Error('回收站里没有这条记录')
  const payload = entry.payload || {}
  if (entry.kind === 'person' || entry.kind === 'group') await restorePerson(core, id, entry, payload)
  else if (entry.kind === 'memoryItem') restoreMemory(core, payload)
  else if (entry.kind === 'historyEntry') restoreHistory(core, payload)
  else if (entry.kind === 'schedule') restoreSchedule(core, payload)
  else throw new Error(`未知的回收站类型：${entry.kind}`)
  ensureTrash(core)
  core.state.trash = core.state.trash.filter((item) => item.id !== id)
  await removeEntryDir(core, id)
  await core.save()
  core.audit('trash.restore', { id, kind: entry.kind, label: entry.label })
  core.emitChange('trash', { id, restored: true })
  return { id, kind: entry.kind, label: entry.label }
}

export async function discardTrashEntry(core, id) {
  ensureTrash(core)
  const entry = core.state.trash.find((item) => item.id === id)
  if (!entry) return null
  await removeEntryDir(core, id)
  core.state.trash = core.state.trash.filter((item) => item.id !== id)
  await core.save()
  core.audit('trash.discard', { id, kind: entry.kind, label: entry.label })
  core.emitChange('trash', { id, discarded: true })
  return entry
}

export async function purgeExpiredTrash(core, { now = Date.now() } = {}) {
  const days = trashRetentionDays(core)
  const list = ensureTrash(core)
  const expired = list.filter((entry) => (Number(entry.deletedAt) || 0) + days * DAY_MS <= now)
  if (!expired.length) return 0
  for (const entry of expired) await removeEntryDir(core, entry.id)
  const ids = new Set(expired.map((entry) => entry.id))
  core.state.trash = list.filter((entry) => !ids.has(entry.id))
  await core.save()
  core.audit('trash.purge', { count: expired.length, days })
  core.emitChange('trash', { purged: expired.length })
  return expired.length
}
