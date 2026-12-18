/**
 * Cross-adapter identity merge: one person asks the merge command and gets a
 * six-digit code valid for 60 seconds; a different person on another adapter
 * sends that code to its merge command and the two person records become one.
 */

export const MERGE_CODE_TTL_MS = 60_000

function sixDigits() {
  return String(Math.floor(100000 + Math.random() * 900000))
}

function codeMap(core) {
  core.state.mergeCodes ||= {}
  return core.state.mergeCodes
}

function active(entry, now = Date.now()) {
  return entry && entry.code && Number(entry.expiresAt) > now ? entry : null
}

/** The active code a person already holds (or ''), for diagnostics/tests. */
export function mergeCodeFor(core, personId, now = Date.now()) {
  const entry = active(codeMap(core)[personId], now)
  return entry ? String(entry.code) : ''
}

/**
 * Mint a code for this person, reusing an unexpired one. One unexpired code
 * per user: issuing again before it expires hands back the same code.
 */
export async function issueMergeCode(core, { personId, adapterId, now = Date.now() } = {}) {
  if (!personId) throw new Error('认不出你是谁')
  const map = codeMap(core)
  const current = active(map[personId], now)
  if (current) return { ...current }
  // Drop stale entries so the map cannot grow forever.
  for (const [key, entry] of Object.entries(map)) if (!active(entry, now)) delete map[key]
  let code = sixDigits()
  const taken = new Set(Object.values(map).map((entry) => entry.code))
  while (taken.has(code)) code = sixDigits()
  const entry = { code, expiresAt: now + MERGE_CODE_TTL_MS, adapterId, personId }
  map[personId] = entry
  core.audit('person.merge_code', { personId, adapterId, expiresAt: entry.expiresAt })
  await core.save()
  return { ...entry }
}

/** Redeem a code from another adapter: the code's owner survives the merge. */
export async function redeemMergeCode(core, { personId, adapterId, code, now = Date.now() } = {}) {
  const typed = String(code || '').trim()
  if (!personId) return { ok: false, error: '认不出你是谁，先发一句话再合并。' }
  if (!/^\d{6}$/.test(typed)) return { ok: false, error: '匹配码是 6 位数字。' }
  const map = codeMap(core)
  for (const [key, entry] of Object.entries(map)) if (!active(entry, now)) delete map[key]
  const entry = Object.values(map).find((item) => item.code === typed)
  if (!entry) return { ok: false, error: '匹配码不对或已过期。' }
  if (entry.personId === personId) return { ok: false, error: '不能和自己合并。' }
  if (String(entry.adapterId) === String(adapterId)) {
    return { ok: false, error: '要在另一个适配器上的账号里输入匹配码。' }
  }
  const from = core.person(personId)
  const to = core.person(entry.personId)
  if (!from || !to) return { ok: false, error: '用户不存在了，重新生成匹配码。' }
  const fromName = from.name || from.id
  const toName = to.name || to.id
  const merged = await core.mergePeople({ fromId: personId, toId: entry.personId })
  // Codes of both sides are spent: the merged person may mint a fresh one.
  delete map[personId]
  delete map[entry.personId]
  await core.save()
  core.audit('person.merge_redeem', { fromId: personId, toId: entry.personId, adapterId: entry.adapterId, redeemerAdapterId: adapterId })
  return { ok: true, fromId: personId, toId: entry.personId, fromName, toName, person: merged }
}
