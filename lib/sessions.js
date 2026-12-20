/**
 * Session housekeeping. A person's workspace is where their agent lives, and
 * the GUI groups sessions by workspace; leaving every past session live turns
 * that group into a pile and makes the chat agent look like it forgot where it
 * was. So: one live session per person, the rest archived, and the live one is
 * resumed next time instead of minting a new one.
 */

import fs from 'node:fs'
import path from 'node:path'

import { sessionTitleText } from './title.js'

const PERSON_WORKSPACE = /[\\/]people[\\/]([^\\/]+)[\\/]workspace[\\/]?$/

export function latestPersonConversation(core, personId, { withSession = false } = {}) {
  let latest = null
  for (const conversation of Object.values(core?.state?.conversations || {})) {
    if (!conversation?.personId || conversation.personId !== personId) continue
    if (withSession && !conversation.agentSessionId) continue
    if (!latest || (Number(conversation.lastIncomingAt) || 0) >= (Number(latest.lastIncomingAt) || 0)) latest = conversation
  }
  return latest
}

/**
 * Title the GUI shows above a person's sessions: one workspace per person,
 * named after the person and the chat their agent lives in.
 * `OC · 名字(适配器 · 会话ID)`.
 */
export function personWorkspaceTitle(core, person) {
  const name = String(person?.name || person?.id || '朋友')
  const conversation = latestPersonConversation(core, person?.id)
  const adapter = conversation ? String(core?.adapterLabel?.(conversation.adapterId) || conversation.adapterId) : ''
  const chatId = conversation ? String(conversation.chatId ?? '') : ''
  const tail = [adapter, chatId].filter(Boolean).join(' · ')
  return `OC · ${name}${tail ? `(${tail})` : ''}`
}

/** Refresh the title of the person's workspace after the active chat changes. */
export async function refreshWorkspaceTitle(ctx, core, personId) {
  const id = String(personId || '')
  const registry = serviceOf(ctx, 'workspaceRegistry')
  const person = core?.person?.(id)
  if (!id || !person || !registry?.list) return false
  const title = personWorkspaceTitle(core, person)
  let changed = false
  for (const workspace of registry.list() || []) {
    if (personOfWorkspace(workspace?.path) !== id) continue
    if (!title || workspace.title === title || typeof workspace.setTitle !== 'function') continue
    try {
      await workspace.setTitle(title)
      changed = true
      core?.audit?.('workspace.title', { personId: id, title })
    } catch (error) {
      core?.audit?.('workspace.title_failed', { personId: id, error: String(error?.message || error) })
    }
  }
  return changed
}

/** Which person a workspace path belongs to, or null when it is not ours. */
export function personOfWorkspace(workspacePath) {
  const match = PERSON_WORKSPACE.exec(String(workspacePath || ''))
  return match ? match[1] : null
}

/**
 * Keep at most one live session per person workspace.
 * `keepByPerson` maps personId to the session that must survive (the one the
 * conversation is bound to).
 */
export async function tidyWorkspaces(ctx, core, { keepByPerson = {}, stopActivity = false, rename = true, archiveLegacy = true } = {}) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  if (!registry?.list || !registry?.archiveSession) {
    core?.audit?.('sessions.tidy_skipped', { reason: 'no-registry', list: typeof registry?.list, archive: typeof registry?.archiveSession })
    return { archived: 0, kept: 0, skipped: 'no-registry' }
  }
  const archivedIds = new Set()
  let archived = 0
  let kept = 0
  let workspaces = []
  try {
    workspaces = registry.list() || []
  } catch (error) {
    core?.audit?.('sessions.tidy_skipped', { reason: 'list-failed', error: String(error?.message || error) })
    return { archived: 0, kept: 0, skipped: 'list-failed' }
  }
  core?.audit?.('sessions.tidy_scan', { workspaces: workspaces.length })
  const seen = new Set()
  for (const workspace of workspaces) {
    // The old 1.x plugin's workspaces (delta-chat/users/...) are superseded by
    // the migrated data; their sessions are history, so put them away.
    if (archiveLegacy && /[\\/]delta-chat[\\/]users[\\/]/.test(String(workspace?.path || ''))) {
      for (const id of (workspace.sessionIds || []).map(String)) {
        if (registry.archivedSessionIds?.includes?.(id)) continue
        try {
          await registry.archiveSession(id, { stopActivity: true })
          archived += 1
        } catch {}
      }
      continue
    }
    const personId = personOfWorkspace(workspace?.path)
    if (!personId) continue
    seen.add(personId)
    const person = core?.person?.(personId)
    if (person?.kind === 'group') {
      for (const conversation of Object.values(core?.state?.conversations || {})) {
        if (conversation?.personId !== personId || !conversation.agentSessionId) continue
        renameSessionTitle(ctx, core, conversation.agentSessionId, {
          kind: 'group',
          chat: { name: person.name || conversation.name, history: conversation.history || [] },
        })
      }
    }
    if (rename) {
      const title = person ? personWorkspaceTitle(core, person) : ''
      if (title && workspace.title !== title && typeof workspace.setTitle === 'function') {
        try { await workspace.setTitle(title) } catch {}
      }
    }
    const ids = (workspace.sessionIds || []).map(String)
      .filter((id) => !(registry.archivedSessionIds?.includes?.(id)))
    if (!ids.length) continue
    const wanted = keepByPerson[personId] ? String(keepByPerson[personId]) : ''
    const survivor = ids.includes(wanted) ? wanted : ids[0]
    kept += 1
    for (const id of ids) {
      if (id === survivor) continue
      try {
        await registry.archiveSession(id, stopActivity ? { stopActivity: true } : undefined)
        archivedIds.add(id)
        archived += 1
      } catch (error) {
        core?.audit?.('sessions.archive_failed', { sessionId: id, error: String(error?.message || error) })
      }
    }
  }
  // A person whose workspace record disappeared (or never existed) gets it
  // back, with their live session attached.
  for (const [personId, sessionId] of Object.entries(keepByPerson || {})) {
    if (!personId || !sessionId || seen.has(personId)) continue
    if (await ensureWorkspace(ctx, core, { personId, sessionId })) kept += 1
  }
  if (archived) core?.audit?.('sessions.tidied', { archived, kept, workspaces: workspaces.length })
  return { archived, kept, archivedIds: [...archivedIds] }
}

/** The session each conversation wants to come back to. */
export function liveSessions(core) {
  const map = {}
  const people = new Set(Object.values(core?.state?.conversations || {})
    .map((conversation) => conversation?.personId)
    .filter(Boolean))
  for (const personId of people) {
    const conversation = latestPersonConversation(core, personId, { withSession: true })
    if (conversation) map[personId] = conversation.agentSessionId
  }
  return map
}

function serviceOf(ctx, name) {
  try {
    return ctx?.get?.(name) || ctx?.[name] || null
  } catch {
    return null
  }
}

/** Give the session a readable name; master's rule: "[类型] 最近一句话". */
export function renameSessionTitle(ctx, core, sessionId, { kind = 'friend', chat = null, extra = '' } = {}) {
  const id = String(sessionId || '')
  if (!id) return false
  try {
    const titles = serviceOf(ctx, 'sessionTitle')
    const sessions = serviceOf(ctx, 'sessions')
    const session = sessions?.get?.(id)
    if (!titles?.rename || !session) return false
    const title = sessionTitleText({ kind, chat, extra })
    const current = titles.get?.(session)?.title || ''
    if (current === title) return false
    titles.rename(session, title)
    core?.audit?.('session.title', { sessionId: id, title })
    return true
  } catch (error) {
    core?.audit?.('session.title_failed', { sessionId: id, error: String(error?.message || error) })
    return false
  }
}

/** Session ids that exist on disk (`~/.dsh/sessions/<workspace-key>/<id>`). */
function storedSessionIds(core) {
  const root = path.join(path.dirname(String(core?.root || path.join(process.env.HOME || '', '.dsh', 'ouk'))), 'sessions')
  const out = []
  let groups = []
  try {
    groups = fs.readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory())
  } catch {
    return out
  }
  for (const group of groups) {
    const dir = path.join(root, group.name)
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).filter((item) => item.isDirectory())
    } catch {
      continue
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name, 'session.v4.jsonl.zstd')
      const legacy = path.join(dir, entry.name, 'session.v4.jsonl')
      if (fs.existsSync(file) || fs.existsSync(legacy)) out.push(entry.name)
    }
  }
  return out
}

/**
 * Make sure the person's live session is attached to their workspace. The GUI
 * groups by workspace, so a session that lost its workspace (or never got one)
 * shows up as "Ungrouped" and loses its preset label.
 */
export async function ensureWorkspace(ctx, core, { personId, sessionId } = {}) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  const person = core?.person?.(personId)
  if (!registry?.create || !person || !sessionId) return false
  const cwd = path.join(core.personDir(person.id), 'workspace')
  try {
    const workspace = await registry.create(cwd, personWorkspaceTitle(core, person))
    const listed = (workspace?.sessionIds || []).map(String).includes(String(sessionId))
    if (!listed && typeof workspace?.attachSession === 'function') await workspace.attachSession(String(sessionId))
    return true
  } catch (error) {
    core?.audit?.('workspace.attach_failed', { personId: person.id, sessionId: String(sessionId), error: String(error?.message || error) })
    return false
  }
}

/**
 * Sessions the GUI has nowhere to put: not owned by any workspace and not
 * archived yet ("Ungrouped" in the sidebar). Archiving them is bookkeeping,
 * not deletion - the transcripts stay on disk.
 */
export async function archiveUngrouped(ctx, core, { keep = [] } = {}) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  const sessions = serviceOf(ctx, 'sessions')
  if (!registry?.archiveSession || !sessions?.list) {
    core?.audit?.('sessions.ungrouped_skipped', { reason: 'no-service' })
    return { candidates: [], archived: 0, failed: 0, skipped: 'no-service' }
  }
  const accounted = new Set()
  for (const workspace of registry.list() || []) {
    for (const id of workspace.sessionIds || []) accounted.add(String(id))
  }
  const archivedIds = new Set((registry.archivedSessionIds || []).map(String))
  const protect = new Set(keep.map(String))
  // `sessions.list()` only knows the sessions this process has opened; the
  // sidebar also shows stored ones, so the transcript folders are the honest
  // source of truth.
  const known = new Set((sessions.list() || []).map((session) => String(session?.id ?? session)))
  for (const id of storedSessionIds(core)) known.add(id)
  const candidates = [...known]
    .filter((id) => id && !accounted.has(id) && !archivedIds.has(id) && !protect.has(id))
  let archived = 0
  let failed = 0
  for (const id of candidates) {
    try {
      await registry.archiveSession(id, { stopActivity: true })
      archived += 1
    } catch (error) {
      failed += 1
      core?.audit?.('sessions.archive_failed', { sessionId: id, error: String(error?.message || error) })
    }
  }
  core?.audit?.('sessions.ungrouped', { candidates: candidates.length, archived, failed })
  return { candidates, archived, failed }
}
