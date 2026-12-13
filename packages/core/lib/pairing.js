/**
 * First-run pairing: until an owner is bound, the bot answers `/pair 123456`
 * from whoever typed the code shown in the settings page. Six digits, limited
 * attempts per sender, and a lockout — the same shape as 1.x, no transport in
 * sight.
 */

const MAX_ATTEMPTS = 5
const LOCK_MS = 10 * 60_000

function sixDigits() {
  return String(Math.floor(100000 + Math.random() * 900000))
}

/** Is there an owner already? (A person with isOwner; adapters share it.) */
function hasOwner(core) {
  return Boolean(core.ownerPerson?.() || Object.values(core.state.people || {}).some((person) => person.isOwner))
}

/** One code per process; regenerated when the owner is cleared. */
export function ensurePairCode(core) {
  if (hasOwner(core)) return ''
  if (!core.state.pairCode) core.state.pairCode = sixDigits()
  return core.state.pairCode
}

export function pairCode(core) {
  return hasOwner(core) ? '' : String(core.state.pairCode || '')
}

/** Forget attempts when the owner changes. */
export function resetPairAttempts(core) {
  core.pairAttempts?.clear?.()
}

/**
 * Returns {handled:true, ok, text} when the text was a pairing attempt.
 * `person` is the sender, already resolved by the core.
 */
export async function handlePair(core, { conversation, person, arg }) {
  const typed = String(arg || '').trim()
  if (!typed) {
    return { handled: true, ok: false, text: `要输入六位配对码，比如 /pair ${pairCode(core) || '123456'}` }
  }
  if (hasOwner(core)) return { handled: true, ok: false, text: '已经有主人了。' }
  const code = pairCode(core)
  if (!code) return { handled: true, ok: false, text: '现在不能配对。' }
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
  core.audit('owner.paired', { personId, adapterId: conversation?.adapterId || null })
  return { handled: true, ok: true, text: `好，${core.displayName()} 记住你了。` }
}
