import { randomUUID } from 'node:crypto'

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
    const now = this.now()
    const atMs = at ? Date.parse(at) : now + Math.max(1, Number(afterSeconds) || 0) * 1000
    if (!Number.isFinite(atMs)) throw new Error('bad time')
    if (atMs <= now) throw new Error('that time has already passed')
    const entry = {
      id: randomUUID(),
      conversationKey,
      adapterId,
      chatId,
      text: String(text || '').slice(0, 1000),
      note: String(note || '').slice(0, 200),
      at: atMs,
      everySeconds: everySeconds ? Math.max(30, Number(everySeconds)) : null,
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
    if (patch.text !== undefined) {
      const text = String(patch.text || '').trim()
      if (!text) throw new Error('empty text')
      hit.text = text.slice(0, 1000)
    }
    if (patch.at !== undefined || patch.afterSeconds !== undefined) {
      const atMs = patch.at ? Date.parse(patch.at) : now + Math.max(1, Number(patch.afterSeconds) || 0) * 1000
      if (!Number.isFinite(atMs)) throw new Error('bad time')
      if (atMs <= now) throw new Error('that time has already passed')
      hit.at = atMs
    }
    if (patch.everySeconds !== undefined) hit.everySeconds = patch.everySeconds ? Math.max(30, Number(patch.everySeconds)) : null
    if (patch.conversationKey !== undefined && patch.conversationKey) hit.conversationKey = String(patch.conversationKey)
    if (patch.adapterId !== undefined && patch.adapterId) hit.adapterId = String(patch.adapterId)
    if (patch.chatId !== undefined && patch.chatId) hit.chatId = patch.chatId
    this.core.audit('schedule.update', { id: hit.id, at: hit.at, every: hit.everySeconds })
    this.core.save().catch(() => {})
    return hit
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
