const MINUTE_MS = 60_000
const MAX_WAKE_MINUTES = 24 * 60
const RECENT_EXCHANGE_MS = 3 * MINUTE_MS

/** The fastest interval the model may choose, in minutes. */
export function wakeMinMinutes(core) {
  const value = Number(core?.setting?.('wakeMinMinutes'))
  return Math.max(1, Math.min(120, Math.round(Number.isFinite(value) && value > 0 ? value : 1)))
}

/** This chat's current rhythm: its own remembered interval, else the global default. */
export function wakeIntervalMinutes(core, conversation = null) {
  const min = wakeMinMinutes(core)
  const global = Number(core?.setting?.('wakeEveryMinutes'))
  const fallback = Math.max(min, Math.min(MAX_WAKE_MINUTES, Math.round(Number.isFinite(global) && global > 0 ? global : 20)))
  if (!conversation) return fallback
  const own = Number(conversation.wakeEveryMinutes)
  if (!Number.isFinite(own) || own <= 0) return fallback
  return Math.max(min, Math.min(MAX_WAKE_MINUTES, Math.round(own)))
}

/** Point the chat's clock at its next free moment, without changing its rhythm. */
export function scheduleNextWake(core, conversation, now = Date.now()) {
  const step = wakeIntervalMinutes(core, conversation)
  conversation.wakeAt = now + step * MINUTE_MS
  return step
}

/** Apply one of the model's directions, remember the resulting rhythm, and reschedule. */
export function chooseWakeDirection(core, conversation, direction, now = Date.now()) {
  const way = String(direction || '').trim().toLowerCase()
  if (!['sooner', 'later', 'same'].includes(way)) throw new Error('direction must be sooner, later, or same')
  const base = wakeIntervalMinutes(core, conversation)
  const wanted = way === 'sooner' ? base / 2 : way === 'later' ? base * 1.5 : base
  const step = Math.max(wakeMinMinutes(core), Math.min(MAX_WAKE_MINUTES, Math.round(wanted)))
  conversation.wakeEveryMinutes = step
  conversation.wakeAt = now + step * MINUTE_MS
  return { direction: way, base, step, at: conversation.wakeAt }
}

/**
 * The autonomous free-moment clock. Each tick gathers each person's latest
 * private chat, gives a never-scheduled chat its first future clock, and lets
 * due chats enter the engine's normal per-conversation queue. It deliberately
 * skips groups, quiet hours, chats with a very recent exchange and busy chats.
 */
export class FreeTimeClock {
  constructor(core, { now = () => Date.now(), logger = null } = {}) {
    this.core = core
    this.now = now
    this.logger = logger
    this.timer = null
    this.handler = null
    this.isBusy = null
  }

  start({ handler, intervalMs = 45_000, isBusy = null } = {}) {
    if (this.timer) return
    this.handler = typeof handler === 'function' ? handler : null
    this.isBusy = typeof isBusy === 'function' ? isBusy : null
    this.timer = setInterval(() => {
      this.tick().catch(() => {})
    }, Math.max(1000, Number(intervalMs) || 45_000))
    this.timer.unref?.()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.handler = null
  }

  async tick() {
    if (!this.handler) return 0
    if (this.core.enabled === false || this.core.loaded === false) return 0
    if (this.core.inQuietHours?.()) return 0
    const now = this.now()
    const latest = new Map()
    for (const conversation of Object.values(this.core.state?.conversations || {})) {
      if (!conversation || conversation.isGroup || !conversation.personId) continue
      if (!Array.isArray(conversation.history) || !conversation.history.length) continue
      const current = latest.get(conversation.personId)
      if (!current || (Number(conversation.lastIncomingAt) || 0) >= (Number(current.lastIncomingAt) || 0)) {
        latest.set(conversation.personId, conversation)
      }
    }
    let changed = false
    const due = []
    for (const conversation of latest.values()) {
      const at = Number(conversation.wakeAt) || 0
      if (!at) {
        scheduleNextWake(this.core, conversation, now)
        changed = true
        this.core.audit?.('free.schedule', {
          adapterId: conversation.adapterId,
          chatId: conversation.chatId,
          minutes: wakeIntervalMinutes(this.core, conversation),
          nextAt: conversation.wakeAt,
        })
        continue
      }
      if (at > now) continue
      const lastTouch = Math.max(Number(conversation.lastIncomingAt) || 0, Number(conversation.lastReplyAt) || 0)
      if (lastTouch > 0 && now - lastTouch < RECENT_EXCHANGE_MS) {
        scheduleNextWake(this.core, conversation, now)
        changed = true
        this.core.audit?.('free.defer', {
          adapterId: conversation.adapterId,
          chatId: conversation.chatId,
          reason: 'recent-exchange',
        })
        continue
      }
      if (this.isBusy?.(conversation.key)) continue
      const idleMinutes = lastTouch > 0 ? Math.max(0, (now - lastTouch) / MINUTE_MS) : 0
      scheduleNextWake(this.core, conversation, now)
      conversation.lastProactiveAskAt = now
      changed = true
      due.push({ conversation, idleMinutes })
    }
    if (changed) {
      try {
        await this.core.save?.()
      } catch {}
    }
    for (const { conversation, idleMinutes } of due) {
      this.core.audit?.('free.ask', {
        adapterId: conversation.adapterId,
        chatId: conversation.chatId,
        idleMinutes: Math.round(idleMinutes),
        nextAt: conversation.wakeAt,
      })
      let result
      try {
        result = this.handler(conversation, idleMinutes)
      } catch (error) {
        this.#error(conversation, error)
        continue
      }
      Promise.resolve(result).catch((error) => this.#error(conversation, error))
    }
    return due.length
  }

  #error(conversation, error) {
    this.core.audit?.('free.error', {
      adapterId: conversation.adapterId,
      chatId: conversation.chatId,
      error: String(error?.message || error).slice(0, 200),
    })
    this.logger?.warn?.(`[ouk] free moment: ${error?.message || error}`)
  }
}
