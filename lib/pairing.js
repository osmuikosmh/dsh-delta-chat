/**
 * Owner pairing: the pair command mints a six-digit code valid for 60 seconds;
 * the code is shown only in the settings page, and the command with a code
 * from any chat binds that person as the owner. No code exists until somebody
 * asks for one, and a second ask before expiry keeps the same code.
 */

export const PAIR_CODE_TTL_MS = 60_000
const MAX_ATTEMPTS = 5
const LOCK_MS = 10 * 60_000

function sixDigits() {
  return String(Math.floor(100000 + Math.random() * 900000))
}

/** Is there an owner already? (A person with isOwner; adapters share it.) */
function hasOwner(core) {
  return Boolean(core.ownerPerson?.() || Object.values(core.state.people || {}).some((person) => person.isOwner))
}

function activePairCode(core, now = Date.now()) {
  const code = String(core.state.pairCode || '')
  const expiresAt = Number(core.state.pairCodeExpiresAt || 0)
  return code && expiresAt > now ? code : ''
}

/** The code shown in the settings page, or '' when none is active. */
export function pairCode(core, now = Date.now()) {
  return hasOwner(core) ? '' : activePairCode(core, now)
}

/** When the active code stops working (0 when there is none). */
export function pairCodeExpiresAt(core, now = Date.now()) {
  if (hasOwner(core)) return 0
  return activePairCode(core, now) ? Number(core.state.pairCodeExpiresAt || 0) : 0
}

/**
 * Mint a code unless an unexpired one already exists for this ownerless core.
 * Returns the code (the same one when still valid). Only called by the pair command.
 */
export async function issuePairCode(core, { now = Date.now() } = {}) {
  if (hasOwner(core)) return ''
  const current = activePairCode(core, now)
  if (current) return current
  core.state.pairCode = sixDigits()
  core.state.pairCodeExpiresAt = now + PAIR_CODE_TTL_MS
  core.audit('owner.pair_code', { expiresAt: core.state.pairCodeExpiresAt })
  await core.save()
  core.emitChange?.('pair', { expiresAt: core.state.pairCodeExpiresAt })
  return core.state.pairCode
}

/** Forget attempts when the owner changes. */
export function resetPairAttempts(core) {
  core.pairAttempts?.clear?.()
}

/**
 * Returns {handled:true, ok, text} when the text was a pairing attempt.
 * `person` is the sender, already resolved by the core.
 */
export async function handlePair(core, { conversation, person, arg, prefix = '' }) {
  const pair = `${prefix}pair`
  if (hasOwner(core)) return { handled: true, ok: false, text: '已经有主人了。' }
  const typed = String(arg || '').trim()
  if (!typed) {
    await issuePairCode(core)
    return { handled: true, ok: true, text: `配对码已生成，60 秒内有效，在设置页「核心」卡片里查看；然后在聊天里发 ${pair} 六位配对码。` }
  }
  const code = pairCode(core)
  if (!code) return { handled: true, ok: false, text: `配对码不存在或已过期，先发 ${pair} 生成新的配对码。` }
  const personId = person?.personId || person?.id || conversation?.personId || ''
  const key = String(personId || conversation?.key || '')
  core.pairAttempts ||= new Map()
  const attempt = core.pairAttempts.get(key) || { count: 0, lockedUntil: 0 }
  if (attempt.lockedUntil > Date.now()) {
    core.audit('owner.pair_locked', { key })
    return { handled: true, ok: false, text: '试太多次了，过十分钟再说。' }
  }
  if (typed !== code) {
    attempt.count += 1
    if (attempt.count >= MAX_ATTEMPTS) attempt.lockedUntil = Date.now() + LOCK_MS
    core.pairAttempts.set(key, attempt)
    core.audit('owner.pair_failed', { key, count: attempt.count, locked: Boolean(attempt.lockedUntil) })
    return { handled: true, ok: false, text: '配对码不对。' }
  }
  core.pairAttempts.delete(key)
  if (!personId) return { handled: true, ok: false, text: '认不出你是谁，先发一句话再配对。' }
  await core.setOwner(personId)
  core.state.pairCode = ''
  core.state.pairCodeExpiresAt = 0
  await core.save()
  core.emitChange?.('pair', { expiresAt: 0 })
  core.audit('owner.paired', { personId, adapterId: conversation?.adapterId || null })
  return { handled: true, ok: true, text: `好，${core.displayName()} 记住你了。` }
}
