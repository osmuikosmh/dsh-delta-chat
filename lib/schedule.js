import { randomUUID } from 'node:crypto'

const MAX_TEXT = 1000
const MIN_EVERY_SECONDS = 30
const MAX_EVERY_SECONDS = 366 * 24 * 60 * 60

export function checkScheduleText(value) {
  const text = String(value ?? '').trim()
  if (!text) throw new Error('empty text')
  if (text.length > MAX_TEXT) throw new Error('text too long')
  return text
}

export function checkScheduleTime({ at, afterSeconds, now }) {
  const atMs = at ? Date.parse(at) : now + Math.max(1, Number(afterSeconds) || 0) * 1000
  if (!Number.isFinite(atMs)) throw new Error('bad time')
  if (atMs <= now) throw new Error('that time has already passed')
  return atMs
}

export function checkRepeat(value) {
  if (value === null || value === undefined || value === '') return null
  const seconds = Number(value)
  if (seconds === 0) return null
  if (!Number.isInteger(seconds) || seconds < MIN_EVERY_SECONDS || seconds > MAX_EVERY_SECONDS) throw new Error('bad repeat')
  return seconds
}


/**
 * Timed messages the model gives itself ("remind me in 20 minutes", "every
 * morning at nine"). They live in core state, so a restart keeps them; due
 * ones are handed to a caller-supplied handler (the engine), never sent here.
 */
export class ScheduleBook {
  constructor(core, { now = () => Date.now() } = {}) {
    this.core = core
    this.now = now
    this.timer = null
    this.handler = null
  }

  get state() {
    return this.core.state
  }

  list(conversationKey = null) {
    const all = this.state.schedules || []
    return conversationKey ? all.filter((entry) => entry.conversationKey === conversationKey) : all.slice()
  }

  add({ conversationKey, adapterId, chatId, text, note = '', at = null, afterSeconds = null, everySeconds = null }) {
    const target = this.#checkTarget(conversationKey)
    const cleanText = checkScheduleText(text)
    const now = this.now()
    const atMs = checkScheduleTime({ at, afterSeconds, now })
    const every = checkRepeat(everySeconds)
    const entry = {
      id: randomUUID(),
      conversationKey: target,
      adapterId,
      chatId,
      text: cleanText,
      note: String(note || '').slice(0, 200),
      at: atMs,
      everySeconds: every,
      createdAt: now,
    }
    this.state.schedules ||= []
    this.state.schedules.push(entry)
    this.core.audit('schedule.add', { id: entry.id, at: entry.at, every: entry.everySeconds })
    this.core.save().catch(() => {})
    return entry
  }

  /** Change a queued timer in place: time, repeat, target chat or text. */
  update(idPrefix, patch = {}) {
    const wanted = String(idPrefix || '').trim()
    if (!wanted) return null
    const list = this.state.schedules || []
    const hit = list.find((entry) => entry.id === wanted || entry.id.startsWith(wanted))
    if (!hit) return null
    const now = this.now()
    // Validate everything before touching the entry, so a rejected patch leaves
    // the queued timer exactly as it was.
    const next = {}
    if (patch.text !== undefined) next.text = checkScheduleText(patch.text)
    if (patch.at !== undefined || patch.afterSeconds !== undefined) {
      next.at = checkScheduleTime({ at: patch.at, afterSeconds: patch.afterSeconds, now })
    }
    if (patch.everySeconds !== undefined) next.everySeconds = checkRepeat(patch.everySeconds)
    if (patch.conversationKey !== undefined) next.conversationKey = this.#checkTarget(patch.conversationKey)
    if (patch.adapterId !== undefined && patch.adapterId) next.adapterId = String(patch.adapterId)
    if (patch.chatId !== undefined && patch.chatId) next.chatId = patch.chatId
    Object.assign(hit, next)
    this.core.audit('schedule.update', { id: hit.id, at: hit.at, every: hit.everySeconds })
    this.core.save().catch(() => {})
    return hit
  }

  #checkTarget(conversationKey) {
    const target = String(conversationKey || '').trim()
    if (!target) throw new Error('no target')
    const conversations = this.core?.state?.conversations
    if (conversations && !conversations[target]) throw new Error('no target')
    return target
  }

  cancel(idPrefix) {
    const wanted = String(idPrefix || '').trim()
    if (!wanted) return null
    const list = this.state.schedules || []
    const hit = list.find((entry) => entry.id === wanted || entry.id.startsWith(wanted))
    if (!hit) return null
    this.state.schedules = list.filter((entry) => entry !== hit)
    this.core.audit('schedule.cancel', { id: hit.id })
    this.core.save().catch(() => {})
    return hit
  }

  /** Start the clock; `handler(schedule)` is awaited for every due entry. */
  start({ handler, intervalMs = 20_000 } = {}) {
    if (this.timer) return
    this.handler = typeof handler === 'function' ? handler : null
    this.timer = setInterval(() => {
      this.tick().catch(() => {})
    }, Math.max(1000, Number(intervalMs) || 20_000))
    this.timer.unref?.()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  async tick() {
    if (!this.handler) return 0
    const now = this.now()
    const due = (this.state.schedules || []).filter((entry) => Number(entry.at) <= now)
    for (const entry of due) {
      try {
        await this.handler(entry)
      } catch (error) {
        this.core.audit('schedule.error', { id: entry.id, error: String(error?.message || error) })
      }
      if (entry.everySeconds) {
        entry.at = now + entry.everySeconds * 1000
        this.core.audit('schedule.repeat', { id: entry.id, at: entry.at })
      } else {
        this.state.schedules = (this.state.schedules || []).filter((item) => item !== entry)
        this.core.audit('schedule.done', { id: entry.id })
      }
    }
    if (due.length) await this.core.save().catch(() => {})
    return due.length
  }

  /** Next due time across all entries, for tests and status output. */
  nextAt(conversationKey = null) {
    const list = this.list(conversationKey)
    if (!list.length) return 0
    return Math.min(...list.map((entry) => Number(entry.at) || Infinity))
  }
}
