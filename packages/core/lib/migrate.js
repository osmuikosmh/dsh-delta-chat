import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

const LEGACY_ADAPTER = 'delta-chat'

function hashId(adapterId, address) {
  return `p-${createHash('sha1').update(`${adapterId}\u0000${address}`).digest('hex').slice(0, 14)}`
}

async function exists(target) {
  try {
    await fsp.access(target)
    return true
  } catch {
    return false
  }
}

async function copyTree(from, to, { dryRun }) {
  const copied = []
  const entries = await fsp.readdir(from, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const source = path.join(from, entry.name)
    const target = path.join(to, entry.name)
    if (entry.isDirectory()) {
      copied.push(...(await copyTree(source, target, { dryRun })))
    } else if (entry.isFile()) {
      if (!dryRun) {
        await fsp.mkdir(path.dirname(target), { recursive: true })
        await fsp.copyFile(source, target)
      }
      copied.push(target)
    }
  }
  return copied
}

/**
 * Turn the old single-transport state (`chats` keyed by Delta Chat chat id)
 * into the core's shape: people keyed by address, conversations keyed by
 * `adapterId:chatId`. Pure: takes the parsed legacy object, returns the new
 * one, so it can be tested and dry-run without touching disk.
 */
export function transformLegacyState(legacy = {}, { adapterId = LEGACY_ADAPTER } = {}) {
  const people = {}
  const conversations = {}
  const byAddr = new Map()

  const personFor = (address, name = '') => {
    const addr = String(address || '').trim().toLowerCase()
    if (!addr) return null
    const existingId = byAddr.get(addr)
    if (existingId) {
      if (name && !people[existingId].name) people[existingId].name = String(name)
      return existingId
    }
    const id = hashId(adapterId, addr)
    people[id] = {
      id,
      name: String(name || addr),
      isOwner: false,
      identities: [{ adapterId, address: addr }],
      fingerprints: [],
      createdAt: Number(legacy.createdAt) || Date.now(),
    }
    byAddr.set(addr, id)
    return id
  }

  const chats = legacy.chats || {}
  for (const [chatId, chat] of Object.entries(chats)) {
    const wsAddr = chat.workspaceAddr || chat.addr || ''
    const personId = personFor(wsAddr, chat.name)
    if (!personId) continue
    if (chat.name && people[personId].name !== chat.name) people[personId].name = String(chat.name)
    const key = `${adapterId}:${chatId}`
    conversations[key] = {
      key,
      adapterId,
      chatId: String(chatId),
      personId,
      name: String(chat.name || ''),
      address: chat.addr ? String(chat.addr) : null,
      isGroup: Boolean(chat.isGroup),
      createdAt: Number(chat.lastIncomingAt) || Date.now(),
      lastIncomingAt: Number(chat.lastIncomingAt) || 0,
      lastReplyAt: Number(chat.lastReplyAt) || 0,
      lastProactiveAt: Number(chat.lastProactiveAt) || 0,
      lastProactiveAskAt: Number(chat.lastProactiveAskAt) || 0,
      nextWakeAt: Number(chat.nextWakeAt) || 0,
      wakeEveryMinutes: Number(chat.wakeEveryMinutes) || 0,
      history: Array.isArray(chat.history) ? chat.history : [],
      memory: String(chat.memory || ''),
      longMemory: String(chat.longMemory || ''),
      memories: chat.mem && typeof chat.mem === 'object' ? chat.mem : {},
      memoryUpto: Number(chat.memoryUpto) || 0,
      mood: String(chat.mood || ''),
      moodAt: Number(chat.moodAt) || 0,
      members: chat.members && typeof chat.members === 'object' ? chat.members : {},
      fingerprint: chat.fingerprint ? String(chat.fingerprint) : '',
    }
  }

  // The owner may write from several addresses; all of them are one person.
  const ownerAddrs = Array.isArray(legacy.ownerAddrs) ? legacy.ownerAddrs : []
  const ownerChatIds = Array.isArray(legacy.ownerChatIds) ? legacy.ownerChatIds : []
  let ownerPersonId = null
  for (const chatId of ownerChatIds) {
    const conv = conversations[`${adapterId}:${chatId}`]
    if (conv) ownerPersonId = conv.personId
  }
  for (const addr of ownerAddrs) {
    const id = personFor(addr, legacy.displayName || '')
    ownerPersonId ||= id
    if (id !== ownerPersonId) {
      // Fold the alias into the primary owner person.
      const alias = people[id]
      delete people[id]
      const owner = people[ownerPersonId]
      for (const identity of alias.identities) {
        if (!owner.identities.some((item) => item.adapterId === identity.adapterId && item.address === identity.address)) {
          owner.identities.push(identity)
        }
      }
      for (const conv of Object.values(conversations)) if (conv.personId === id) conv.personId = ownerPersonId
    }
  }
  if (ownerPersonId) {
    people[ownerPersonId].isOwner = true
    const fingerprints = [legacy.ownerFingerprint, ...(legacy.ownerFingerprints || [])].filter(Boolean)
    for (const fp of fingerprints) {
      const plain = String(fp).toUpperCase().replace(/[^0-9A-F]/g, '')
      if (plain && !people[ownerPersonId].fingerprints.includes(plain)) people[ownerPersonId].fingerprints.push(plain)
    }
  }
  for (const conv of Object.values(conversations)) {
    if (conv.personId && people[conv.personId]?.isOwner) conv.owner = true
  }
  // 1.x session ids are kept for reference only: those sessions live in the
  // old plugin's folders, and attaching them to a new person workspace is
  // invalid. The new agent starts fresh but keeps the transcript below.
  const lastSessions = legacy.lastSessions && typeof legacy.lastSessions === 'object' ? legacy.lastSessions : null

  return {
    version: 2,
    adapterIds: [adapterId],
    people,
    conversations,
    seen: [],
    stats: legacy.stats && typeof legacy.stats === 'object' ? legacy.stats : {},
    legacy: {
      migratedAt: Date.now(),
      source: 'delta-chat',
      accountId: legacy.accountId ?? null,
      addr: legacy.addr || '',
      displayName: legacy.displayName || '',
      invite: legacy.invite || '',
      mood: legacy.mood || '',
      lastThought: legacy.lastThought || '',
      lastSessions: lastSessions || undefined,
    },
  }
}

/**
 * Which person a legacy `users/<key>` folder belongs to. Keys seen in the
 * wild: the address itself, the workspace address, or the sender fingerprint.
 */
function personForUserDir(key, legacy, state, adapterId) {
  const direct = state.people[hashId(adapterId, key)] ? hashId(adapterId, key) : null
  if (direct) return direct
  for (const [chatId, chat] of Object.entries(legacy.chats || {})) {
    const conv = state.conversations[`${adapterId}:${chatId}`]
    if (!conv) continue
    const fingerprint = String(chat.fingerprint || '').toLowerCase()
    const candidates = [chat.addr, chat.workspaceAddr].map((value) => String(value || '').toLowerCase())
    const matches = candidates.includes(key)
      || (fingerprint && (fingerprint.startsWith(key) || key.startsWith(fingerprint.slice(0, 16))))
    if (matches && state.people[conv.personId]) return conv.personId
  }
  return null
}

/**
 * Copy `~/.dsh/delta-chat` into `~/.dsh/ouk` once. The source is never
 * modified: migration copies, and a failed run leaves the old data usable.
 */
export async function migrateLegacy({ home, dryRun = false, force = false } = {}) {
  const root = path.join(home, 'ouk')
  const legacyRoot = path.join(home, 'delta-chat')
  const targetState = path.join(root, 'state.json')
  const legacyState = path.join(legacyRoot, 'state.json')
  const report = { migrated: false, dryRun, reason: '', people: 0, conversations: 0, copied: [] }

  if (!(await exists(legacyState))) return { ...report, reason: 'legacy-state-missing' }
  if (!force && (await exists(targetState))) return { ...report, reason: 'target-exists' }

  const legacy = JSON.parse(await fsp.readFile(legacyState, 'utf8'))
  const state = transformLegacyState(legacy)
  report.people = Object.keys(state.people).length
  report.conversations = Object.keys(state.conversations).length

  if (!dryRun) {
    await fsp.mkdir(root, { recursive: true })
    await fsp.mkdir(path.join(root, 'people'), { recursive: true })
    await fsp.writeFile(targetState, JSON.stringify(state, null, 2))
    await fsp.copyFile(legacyState, path.join(root, 'state.legacy.json')).catch(() => {})
  }

  // prompts/ keeps the persona files the bot was already living with.
  const legacyPrompts = path.join(legacyRoot, 'prompts')
  if (await exists(legacyPrompts)) {
    report.copied.push(...(await copyTree(legacyPrompts, path.join(root, 'prompts'), { dryRun })))
  }

  // users/<key> becomes people/<personId>. The key is not always an address:
  // 1.x named the folder after the sender fingerprint once one was known, so
  // map by address, workspace address, or fingerprint prefix.
  const legacyUsers = path.join(legacyRoot, 'users')
  if (await exists(legacyUsers)) {
    const dirs = await fsp.readdir(legacyUsers, { withFileTypes: true })
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue
      const key = entry.name.toLowerCase()
      const personId = personForUserDir(key, legacy, state, LEGACY_ADAPTER)
      const person = personId ? state.people[personId] : null
      if (!person) {
        report.skippedUsers = [...(report.skippedUsers || []), entry.name]
        continue
      }
      // 1.x used `users/<addr>` AS the working directory; the core keeps the
      // same files one level down, so friends' cwd never becomes the person dir.
      const from = path.join(legacyUsers, entry.name)
      const to = path.join(root, 'people', personId)
      for (const item of await fsp.readdir(from, { withFileTypes: true })) {
        const source = path.join(from, item.name)
        // Memory pages are core data, not something the friend's agent may read.
        const target = item.name === 'memory' ? path.join(to, 'memory') : path.join(to, 'workspace', item.name)
        if (item.isDirectory()) {
          report.copied.push(...(await copyTree(source, target, { dryRun })))
        } else if (item.isFile()) {
          if (!dryRun) {
            await fsp.mkdir(path.dirname(target), { recursive: true })
            await fsp.copyFile(source, target)
          }
          report.copied.push(target)
        }
      }
    }
  }

  const legacyAudit = path.join(legacyRoot, 'audit.jsonl')
  if (await exists(legacyAudit)) {
    if (!dryRun) await fsp.copyFile(legacyAudit, path.join(root, 'audit.jsonl'))
    report.copied.push(path.join(root, 'audit.jsonl'))
  }
  const legacyAvatar = path.join(legacyRoot, 'avatar.png')
  if (await exists(legacyAvatar)) {
    if (!dryRun) await fsp.copyFile(legacyAvatar, path.join(root, 'avatar.png'))
    report.copied.push(path.join(root, 'avatar.png'))
  }
  const legacyConfig = path.join(legacyRoot, 'config.json')
  if (await exists(legacyConfig)) {
    if (!dryRun) await fsp.copyFile(legacyConfig, path.join(root, 'legacy-config.json'))
    report.copied.push(path.join(root, 'legacy-config.json'))
  }

  return { ...report, migrated: true, reason: 'ok' }
}
