/**
 * Session housekeeping. A person's workspace is where their agent lives, and
 * the GUI groups sessions by workspace; leaving every past session live turns
 * that group into a pile and makes the chat agent look like it forgot where it
 * was. So: one live session per person, the rest archived, and the live one is
 * resumed next time instead of minting a new one.
 */

import path from 'node:path'

const PERSON_WORKSPACE = /[\\/]people[\\/]([^\\/]+)[\\/]workspace[\\/]?$/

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
export async function tidyWorkspaces(ctx, core, { keepByPerson = {}, stopActivity = false } = {}) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  if (!registry?.list || !registry?.archiveSession) return { archived: 0, kept: 0, skipped: 'no-registry' }
  const archivedIds = new Set()
  let archived = 0
  let kept = 0
  let workspaces = []
  try {
    workspaces = registry.list() || []
  } catch {
    return { archived: 0, kept: 0, skipped: 'list-failed' }
  }
  for (const workspace of workspaces) {
    const personId = personOfWorkspace(workspace?.path)
    if (!personId) continue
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
  if (archived) core?.audit?.('sessions.tidied', { archived, kept, workspaces: workspaces.length })
  return { archived, kept, archivedIds: [...archivedIds] }
}

/** The session each conversation wants to come back to. */
export function liveSessions(core) {
  const map = {}
  for (const conversation of Object.values(core?.state?.conversations || {})) {
    if (!conversation?.personId || !conversation.agentSessionId) continue
    map[conversation.personId] = conversation.agentSessionId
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
