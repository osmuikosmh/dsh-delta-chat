import { appendIncoming } from './history.js'
import { commandCatalog, commandFromText, commandPrefixesFor, parseCommand, resolveCommand, runCommand, runCommandSpec } from './commands.js'
import { DEFAULT_THINK_EVERY, ensureGroupPolicy, matchedGroupKeyword, noteGroupPolicy } from './group-policy.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Turns an inbound message into a turn.
 *
 * It is deliberately thin: history, mood fade and memory are bookkeeping, and
 * the actual thinking belongs to a `brain` the caller installs (in production:
 * a DSH subagent; in tests: any async function). Everything it says goes back
 * out through {@link Outbound}, so transports never see core state directly.
 */
export class Engine {
  constructor(core, { brain = null, mood = null, memory = null, evolver = null, judge = null, judgeCommand = null, logger, gapMs = 1200 } = {}) {
    this.core = core
    this.brain = brain
    this.mood = mood
    this.memory = memory
    this.evolver = evolver
    this.judge = judge
    this.judgeCommand = judgeCommand
    this.logger = logger
    this.gapMs = gapMs
    /** @type {Map<string, Promise<any>>} one turn at a time per conversation */
    this.queues = new Map()
    /** Turns currently executing, keyed by conversation. */
    this.active = new Map()
    /** Timers and batch cursors for group conversations. */
    this.groupRuntimes = new Map()
    this.unsubscribe = null
    this.turns = 0
    this.offlineTimer = null
  }

  start() {
    if (this.unsubscribe) return
    this.core.audit('engine.start', { conversations: Object.keys(this.core.state.conversations || {}).length })
    this.unsubscribe = this.core.onMessage((message) => {
      const conversation = message.conversationKey
        ? this.core.state.conversations?.[message.conversationKey]
        : this.core.conversation(message.adapterId, message.chat.id)
      if (conversation?.isGroup) {
        const state = this.#groupRuntime(conversation)
        state.arriving = (Number(state.arriving) || 0) + 1
        this.#receiveGroup(message, conversation, state)
          .catch((error) => {
            this.core.audit('turn.error', { adapterId: message.adapterId, chatId: message.chat.id, error: String(error?.message || error) })
            this.logger?.warn?.(`[ouk] group turn: ${error?.message || error}`)
          })
          .finally(() => {
            state.arriving = Math.max(0, (Number(state.arriving) || 0) - 1)
          })
        return
      }
      if (this.#steer(message)) return
      this.#enqueue(message).catch((error) => {
        this.core.audit('turn.error', { adapterId: message.adapterId, chatId: message.chat.id, error: String(error?.message || error) })
        this.logger?.warn?.(`[ouk] turn: ${error?.message || error}`)
      })
    })
    // Messages that arrived before the core finished loading.
    this.core.flushPendingMessages?.()
  }

  stop() {
    this.unsubscribe?.()
    this.unsubscribe = null
    for (const state of this.groupRuntimes.values()) this.#clearGroupTimers(state)
  }

  /** True while a group has an arrival, timer or active batch in flight. */
  groupBusy(key) {
    const state = this.groupRuntimes.get(key)
    if (!state) return false
    return Boolean(state.arriving || state.processing || state.waitTimer || state.nameTimer || state.steerTimer)
  }

  setBrain(brain) {
    this.brain = brain
  }

  /** Drop queued work for one adapter: its RPC may be gone mid-turn. */
  resetAdapter(adapterId) {
    const prefix = `${adapterId}:`
    for (const key of [...this.queues.keys()]) {
      if (key.startsWith(prefix)) this.queues.delete(key)
    }
    for (const [key, state] of [...this.groupRuntimes.entries()]) {
      if (!key.startsWith(prefix)) continue
      this.#clearGroupTimers(state)
      this.groupRuntimes.delete(key)
    }
  }

  /**
   * A timed message came due: the model reads the situation again and decides
   * whether to speak. The schedule text is context, not a message from anyone,
   * so it never enters the transcript as an incoming line.
   */
  async wake({ conversationKey, text = '', note = '' } = {}) {
    const conversation = this.core.state.conversations[conversationKey]
    if (!conversation || !this.brain) return null
    if (this.core.inQuietHours?.()) {
      this.core.audit('wake.quiet-hours', { chatId: conversation.chatId })
      return null
    }
    const person = this.core.person(conversation.personId)
    const started = Date.now()
    const reply = await this.brain(
      { message: { text: `[自定日程] ${String(text || '')}${note ? `\n（备忘：${note}）` : ''}` }, personId: conversation.personId },
      { conversation, person, core: this.core, outbound: this.core.outbound, wake: true },
    )
    const texts = normalizeReply(reply)
    if (!texts.length) {
      this.core.audit('wake.quiet', { chatId: conversation.chatId, ms: Date.now() - started })
      return null
    }
    await this.core.outbound.say(conversation, texts)
    this.core.audit('wake.done', { chatId: conversation.chatId, lines: texts.length, ms: Date.now() - started })
    return texts
  }

  /** A turn must never wedge its conversation: a transport can be detached
   *  mid-await, and then nothing would ever resolve. */
  #limitMs() {
    const seconds = Number(this.core.setting('agentTimeoutSeconds'))
    return Math.max(60_000, (Number.isFinite(seconds) && seconds > 0 ? seconds : 300) * 1000 + 30_000)
  }

  #steer(message) {
    const key = message.conversationKey
    if (!this.active.has(key) || typeof this.brain?.steer !== 'function') return false
    const conversation = this.core.conversation(message.adapterId, message.chat.id)
    if (!conversation || conversation.isGroup) return false
    if (message.message?.attachments?.length) return false
    const text = String(message.message?.text || '').trim()
    if (!text) return false
    const prefixes = commandPrefixesFor(this.core, conversation.adapterId)
    if (parseCommand(text, prefixes)) return false
    const sender = this.core.person(message.personId)
    let steered = false
    try {
      steered = Boolean(this.brain.steer(message, {
        conversation,
        person: sender,
        sender,
        core: this.core,
        outbound: this.core.outbound,
      }))
    } catch (error) {
      this.core.audit('turn.steer_failed', { chatId: message.chat.id, error: String(error?.message || error).slice(0, 200) })
      return false
    }
    if (!steered) return false
    const incoming = appendIncoming(conversation, message.message, sender)
    this.#refreshMeta(conversation, sender)
    this.#fadeMood(conversation)
    if (message.message.id !== null && message.message.id !== undefined) {
      this.core.outbound.read(conversation, [message.message.id]).catch(() => {})
    }
    this.core.save().catch(() => {})
    this.core.audit('turn.steer', {
      chatId: message.chat.id,
      messageId: message.message.id ?? null,
      chars: text.length,
      seq: incoming?.seq ?? null,
    })
    return true
  }

  #enqueue(message) {
    const key = message.conversationKey
    const previous = this.queues.get(key) || Promise.resolve()
    const limit = this.#limitMs()
    const next = previous.then(async () => {
      this.active.set(key, message)
      let timer = null
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('turn timeout')), limit)
        timer.unref?.()
      })
      try {
        return await Promise.race([this.#turn(message), timeout])
      } finally {
        clearTimeout(timer)
        if (this.active.get(key) === message) this.active.delete(key)
      }
    }).finally(() => {
      if (this.queues.get(key) === next) this.queues.delete(key)
    })
    this.queues.set(key, next)
    return next
  }

  #groupRuntime(conversation) {
    const key = conversation.key
    let state = this.groupRuntimes.get(key)
    if (!state) {
      state = {
        arriving: 0,
        waitTimer: null,
        nameTimer: null,
        steerTimer: null,
        processing: false,
        lastMessage: null,
        bufferedThroughSeq: Math.max(Number(conversation.groupThoughtSeq) || 0, Number(conversation.groupJudgeSeq) || 0),
        steerCursor: 0,
        steerCount: 0,
      }
      this.groupRuntimes.set(key, state)
    }
    return state
  }

  #clearGroupTimers(state) {
    for (const name of ['waitTimer', 'nameTimer', 'steerTimer']) {
      if (!state?.[name]) continue
      clearTimeout(state[name])
      state[name] = null
    }
  }

  #groupWaitMs(key) {
    const value = this.core.setting(key)
    const seconds = value === undefined || value === null || value === '' ? 5 : Number(value)
    if (!Number.isFinite(seconds)) return 5000
    return Math.min(120_000, Math.max(0, Math.round(seconds * 1000)))
  }

  /** A group's learned threshold wins only when it differs from the default;
   *  otherwise the global core setting is the live knob. */
  #groupThinkEvery(policy) {
    const configured = Number(this.core.setting('groupThinkEvery'))
    const fallback = Number.isFinite(configured) && configured > 0
      ? Math.min(30, Math.max(1, Math.round(configured)))
      : DEFAULT_THINK_EVERY
    const learned = Number(policy?.thinkEvery)
    if (Number.isFinite(learned) && learned > 0 && learned !== DEFAULT_THINK_EVERY) {
      return Math.min(30, Math.max(1, Math.round(learned)))
    }
    return fallback
  }

  #mentionsBotName(text) {
    const name = String(this.core.displayName?.() || '').trim().toLowerCase()
    if (!name) return false
    return String(text || '').toLowerCase().includes(name)
  }

  async #receiveGroup(message, conversation, state) {
    const sender = this.core.person(message.personId)
    const person = this.core.person(conversation.personId)
    if (message.message.attachments?.length) {
      message.message.attachments = await this.core.landAttachments(message.message, conversation.personId)
    }
    const handled = await this.#handleGroupCommand(conversation, message, sender, person)
    if (handled) {
      this.core.audit('turn.command', { chatId: message.chat.id, name: String(message.message.text || '').slice(0, 40) })
      return null
    }
    const incoming = appendIncoming(conversation, message.message, sender)
    this.#refreshMeta(conversation, person)
    if (message.message.id !== null && message.message.id !== undefined) {
      await this.core.outbound.read(conversation, [message.message.id])
    }
    this.#fadeMood(conversation)
    if (!this.brain) {
      await this.core.save()
      this.core.audit('turn.skipped', { reason: 'no-brain', chatId: message.chat.id })
      return null
    }
    const policy = ensureGroupPolicy(person)
    if (policy) {
      noteGroupPolicy(person, {
        message: true,
        addressed: message.message.addressed === true,
        keywordHit: Boolean(matchedGroupKeyword(message.message.text, policy)),
      })
    }
    state.lastMessage = message
    state.bufferedThroughSeq = Math.max(
      Number(state.bufferedThroughSeq) || 0,
      Number(conversation.groupThoughtSeq) || 0,
      Number(conversation.groupJudgeSeq) || 0,
    )
    await this.core.save()
    this.#scheduleGroupWindow(conversation, state)
    return incoming
  }

  #scheduleGroupWindow(conversation, state) {
    if (state.processing) {
      this.#scheduleGroupSteer(conversation, state)
      return
    }
    if (state.waitTimer || state.nameTimer || state.steerTimer) return
    const waitMs = this.#groupWaitMs('groupWaitSeconds')
    if (waitMs <= 0) {
      this.#kickGroupPipeline(conversation, state, {})
      return
    }
    state.waitTimer = setTimeout(() => {
      state.waitTimer = null
      this.#kickGroupPipeline(conversation, state, {})
    }, waitMs)
    state.waitTimer.unref?.()
    this.core.audit('turn.group_wait', { chatId: conversation.chatId, waitMs })
  }

  #kickGroupPipeline(conversation, state, { nameReady = false } = {}) {
    if (state.processing) return null
    const message = state.lastMessage
    if (!message) return null
    state.processing = true
    const key = conversation.key
    const previous = this.queues.get(key) || Promise.resolve()
    const limit = this.#limitMs()
    const next = previous.then(async () => {
      this.active.set(key, message)
      let timer = null
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('turn timeout')), limit)
        timer.unref?.()
      })
      try {
        return await Promise.race([this.#groupPipeline(conversation, state, { nameReady }), timeout])
      } finally {
        clearTimeout(timer)
        if (this.active.get(key) === message) this.active.delete(key)
      }
    }).catch((error) => {
      this.core.audit('turn.error', { adapterId: message.adapterId, chatId: message.chat.id, error: String(error?.message || error) })
      this.logger?.warn?.(`[ouk] group turn: ${error?.message || error}`)
      return null
    }).finally(() => {
      state.processing = false
      if (this.queues.get(key) === next) this.queues.delete(key)
    })
    this.queues.set(key, next)
    return next
  }

  #scheduleGroupSteer(conversation, state) {
    if (state.steerTimer) return
    const waitMs = this.#groupWaitMs('groupSteerWaitSeconds')
    if (waitMs <= 0) {
      this.#flushGroupSteer(conversation, state)
      return
    }
    state.steerTimer = setTimeout(() => {
      state.steerTimer = null
      this.#flushGroupSteer(conversation, state)
    }, waitMs)
    state.steerTimer.unref?.()
    this.core.audit('turn.group_steer_wait', { chatId: conversation.chatId, waitMs })
  }

  #flushGroupSteer(conversation, state) {
    state.steerTimer = null
    if (!state.processing) {
      this.#kickGroupPipeline(conversation, state, {})
      return
    }
    const cursor = Number(state.steerCursor) || 0
    const entries = (conversation.history || []).filter((item) => item.role === 'friend' && Number(item.seq) > cursor)
    if (!entries.length) return
    const text = this.#groupSteerText(entries)
    const latest = entries[entries.length - 1]
    let steered = false
    try {
      steered = Boolean(this.brain?.steer?.({
        message: { text },
        personId: latest?.personId ?? null,
      }, {
        conversation,
        person: this.core.person(conversation.personId),
        sender: latest?.personId ? this.core.person(latest.personId) : null,
        core: this.core,
        outbound: this.core.outbound,
      }))
    } catch (error) {
      this.core.audit('turn.group_steer_failed', { chatId: conversation.chatId, error: String(error?.message || error).slice(0, 200) })
      steered = false
    }
    if (!steered) {
      if (state.processing) {
        const retryMs = Math.max(50, Math.min(1000, this.#groupWaitMs('groupSteerWaitSeconds') || 0))
        state.steerTimer = setTimeout(() => {
          state.steerTimer = null
          this.#flushGroupSteer(conversation, state)
        }, retryMs)
        state.steerTimer.unref?.()
      }
      return
    }
    state.steerCursor = Number(entries[entries.length - 1]?.seq) || cursor
    state.steerCount = (Number(state.steerCount) || 0) + entries.length
    this.core.audit('turn.group_steer', { chatId: conversation.chatId, count: entries.length, seq: state.steerCursor, chars: text.length })
  }

  #groupSteerText(entries) {
    const lines = entries.map((entry) => {
      const name = entry.name || '群成员'
      const toYou = entry.addressed === true ? ' (to you)' : ''
      const text = String(entry.text || '').trim() || '[非文字消息]'
      return `- ${name}${toYou}: ${text}`
    })
    return `[Group follow-up batch] ${entries.length} new message(s) arrived while you were working. Check these together with your current reply; do not answer the same thing twice:\n${lines.join('\n')}`
  }

  async #groupPipeline(conversation, state, { nameReady = false } = {}) {
    const person = this.core.person(conversation.personId)
    if (!person || person.kind !== 'group') return null
    const policy = ensureGroupPolicy(person)
    if (!policy) return null
    const cursor = Number(conversation.groupThoughtSeq) || 0
    const judgeRaw = conversation.groupJudgeSeq
    const judgeCursor = judgeRaw === undefined || judgeRaw === null ? cursor : Number(judgeRaw) || 0
    if (judgeRaw === undefined || judgeRaw === null) conversation.groupJudgeSeq = judgeCursor
    const pending = (conversation.history || []).filter((item) => item.role === 'friend' && Number(item.seq) > cursor)
    if (!pending.length) return null
    const fresh = pending.filter((item) => Number(item.seq) > judgeCursor)
    if (!fresh.length) return null
    const thinkEvery = this.#groupThinkEvery(policy)
    const addressed = fresh.some((item) => item.addressed === true)
    const keywordHit = fresh.some((item) => Boolean(matchedGroupKeyword(item.text, policy)))
    const nameMention = fresh.some((item) => this.#mentionsBotName(item.text))
    let trigger = addressed ? 'addressed' : keywordHit ? 'keyword' : fresh.length >= thinkEvery ? 'batch' : ''
    if (!trigger && nameMention) {
      const waitMs = this.#groupWaitMs('groupNameWaitSeconds')
      if (!nameReady && waitMs > 0) {
        if (!state.nameTimer) {
          state.nameTimer = setTimeout(() => {
            state.nameTimer = null
            this.#kickGroupPipeline(conversation, state, { nameReady: true })
          }, waitMs)
          state.nameTimer.unref?.()
          this.core.audit('turn.group_name_wait', { chatId: conversation.chatId, pending: pending.length, fresh: fresh.length, waitMs })
        }
        await this.core.save()
        return null
      }
      trigger = 'name'
    }
    const lastFreshSeq = Number(fresh[fresh.length - 1]?.seq) || judgeCursor
    if (!trigger) {
      const unseen = fresh.filter((item) => Number(item.seq) > (Number(state.bufferedThroughSeq) || 0))
      if (unseen.length) {
        noteGroupPolicy(person, { buffered: unseen.length })
        state.bufferedThroughSeq = Math.max(Number(state.bufferedThroughSeq) || 0, lastFreshSeq)
      }
      this.core.audit('turn.group_buffered', {
        chatId: conversation.chatId,
        pending: pending.length,
        fresh: fresh.length,
        thinkEvery,
      })
      await this.core.save()
      return null
    }
    const activeMessage = state.lastMessage
    if (!activeMessage) return null
    const sender = this.core.person(activeMessage.personId) || null
    const lastBatchSeq = Number(pending[pending.length - 1]?.seq) || 0
    state.steerCursor = lastBatchSeq
    state.steerCount = 0
    if (this.judge) {
      let decision = null
      try {
        decision = await this.judge({
          conversation,
          group: person,
          sender,
          pending,
          policy: { ...policy, thinkEvery },
          trigger,
        })
      } catch (error) {
        this.core.audit('turn.group_judge_error', {
          chatId: conversation.chatId,
          error: String(error?.message || error).slice(0, 200),
        })
        decision = { wake: true, fallback: true, reason: 'error' }
      }
      const wake = decision?.wake !== false
      noteGroupPolicy(person, { judgeCall: true, judgeWake: wake, judgeSkip: !wake })
      conversation.lastGroupJudge = {
        at: Date.now(),
        wake,
        trigger,
        reason: String(decision?.reason || '').slice(0, 120),
        batch: pending.length,
        fallback: Boolean(decision?.fallback),
      }
      if (!wake) {
        const unseen = fresh.filter((item) => Number(item.seq) > (Number(state.bufferedThroughSeq) || 0))
        if (unseen.length) {
          noteGroupPolicy(person, { buffered: unseen.length })
          state.bufferedThroughSeq = Math.max(Number(state.bufferedThroughSeq) || 0, lastFreshSeq)
        }
        conversation.groupJudgeSeq = Number(pending[pending.length - 1]?.seq) || judgeCursor
        this.core.audit('turn.group_judge_skip', {
          chatId: conversation.chatId,
          trigger,
          pending: pending.length,
          fresh: fresh.length,
          thinkEvery,
          reason: conversation.lastGroupJudge.reason,
        })
        await this.core.save()
        return null
      }
      if (decision?.fallback) {
        this.core.audit('turn.group_judge_fallback', {
          chatId: conversation.chatId,
          reason: conversation.lastGroupJudge.reason,
        })
      }
    }
    return this.#finishTurn(activeMessage, conversation, sender, person, {
      groupBatch: pending,
      groupTrigger: trigger,
      groupState: state,
    })
  }

  #groupCommandCandidate(conversation, text) {
    const prefixes = commandPrefixesFor(this.core, conversation.adapterId)
    const parsed = commandFromText(text, prefixes, { anywhere: true })
    if (parsed) return { parsed }
    const raw = String(text || '')
    if (!raw) return null
    for (const item of commandCatalog(this.core, conversation.adapterId)) {
      const words = [item.name, ...(Array.isArray(item.aliases) ? item.aliases : [])]
      for (const name of words) {
        const word = String(name || '').trim()
        // Single-character aliases like “人” are too noisy to trigger a judge.
        if (word.length < 2) continue
        if (/^[a-z0-9_-]+$/i.test(word)) {
          const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          if (new RegExp(`(^|[^a-z0-9_-])${escaped}(?=[^a-z0-9_-]|$)`, 'i').test(raw)) return { hint: word }
        } else if (raw.includes(word)) {
          return { hint: word }
        }
      }
    }
    return null
  }

  async #handleGroupCommand(conversation, message, sender, group) {
    if (!conversation.isGroup || message.message.addressed !== true) return false
    if (!group || group.kind !== 'group') return false
    const text = String(message.message.text || '')
    const candidate = this.#groupCommandCandidate(conversation, text)
    if (!candidate) return false
    const policy = ensureGroupPolicy(group)
    const catalog = commandCatalog(this.core, conversation.adapterId)
    let decision = null
    if (this.judgeCommand) {
      const pending = [{
        role: 'friend',
        name: sender?.name || '群成员',
        personId: sender?.personId || sender?.id || null,
        text,
        addressed: true,
        mentions: Array.isArray(message.message.mentions) ? message.message.mentions : [],
      }]
      try {
        decision = await this.judgeCommand({
          conversation,
          group,
          sender,
          pending,
          policy,
          catalog,
          trigger: 'command',
        })
      } catch (error) {
        this.core.audit('turn.group_command_judge_error', {
          chatId: message.chat.id,
          error: String(error?.message || error).slice(0, 200),
        })
        decision = { command: null, fallback: true, reason: 'error' }
      }
    } else {
      decision = { command: null, fallback: true, reason: 'unavailable' }
    }
    if (!decision || typeof decision !== 'object') decision = { command: null, fallback: true, reason: 'empty' }
    const proposed = decision.command
    if (proposed && typeof proposed === 'object' && !Array.isArray(proposed)) {
      const scope = String(proposed.scope || '').trim().toLowerCase() === 'adapter' ? 'adapter' : 'kernel'
      const command = resolveCommand(this.core, { conversation, scope, name: proposed.name })
      if (command) {
        const ran = await runCommandSpec(this.core, {
          conversation,
          person: sender,
          scope,
          name: proposed.name,
          arg: proposed.arg || '',
        })
        if (ran) {
          this.core.audit('turn.group_command', { chatId: message.chat.id, scope, name: command.name, via: 'judge' })
          return true
        }
      }
      this.core.audit('turn.group_command_invalid', {
        chatId: message.chat.id,
        scope,
        name: String(proposed.name || '').slice(0, 60),
      })
    }
    if (decision.fallback) {
      const prefixes = commandPrefixesFor(this.core, conversation.adapterId)
      const parsed = candidate.parsed || commandFromText(text, prefixes, { anywhere: true })
      if (parsed) {
        const command = resolveCommand(this.core, { conversation, scope: parsed.scope, name: parsed.name })
        if (command) {
          const ran = await runCommandSpec(this.core, {
            conversation,
            person: sender,
            scope: parsed.scope,
            name: parsed.name,
            arg: parsed.arg,
          })
          if (ran) {
            this.core.audit('turn.group_command', { chatId: message.chat.id, scope: parsed.scope, name: command.name, via: 'fallback' })
            return true
          }
        }
      }
    }
    return false
  }

  async #turn(message) {
    const conversation = this.core.conversation(message.adapterId, message.chat.id)
    if (!conversation) return null
    const sender = this.core.person(message.personId)
    const person = conversation.isGroup ? this.core.person(conversation.personId) : sender
    const ownerId = conversation.isGroup ? conversation.personId : message.personId
    if (message.message.attachments?.length) {
      message.message.attachments = await this.core.landAttachments(message.message, ownerId)
    }
    const handled = conversation.isGroup
      ? await this.#handleGroupCommand(conversation, message, sender, person)
      : await runCommand(this.core, { conversation, person: sender, text: message.message.text })
    if (handled) {
      this.core.audit('turn.command', { chatId: message.chat.id, name: String(message.message.text || '').slice(0, 40) })
      return null
    }
    const incoming = appendIncoming(conversation, message.message, sender)
    this.#refreshMeta(conversation, person)
    if (message.message.id !== null && message.message.id !== undefined) {
      await this.core.outbound.read(conversation, [message.message.id])
    }
    this.#fadeMood(conversation)
    await this.core.save()

    if (!this.brain) {
      this.core.audit('turn.skipped', { reason: 'no-brain', chatId: message.chat.id })
      return null
    }
    let groupBatch = null
    let groupTrigger = ''
    if (conversation.isGroup && person?.kind === 'group') {
      const policy = ensureGroupPolicy(person)
      const addressed = message.message.addressed === true
      const keyword = matchedGroupKeyword(message.message.text, policy)
      const cursor = Number(conversation.groupThoughtSeq) || 0
      const judgeRaw = conversation.groupJudgeSeq
      const judgeCursor = judgeRaw === undefined || judgeRaw === null ? cursor : Number(judgeRaw) || 0
      if (judgeRaw === undefined || judgeRaw === null) conversation.groupJudgeSeq = judgeCursor
      const pending = (conversation.history || []).filter((item) => item.role === 'friend' && Number(item.seq) > cursor)
      if (!pending.length && incoming) pending.push(incoming)
      const fresh = pending.filter((item) => Number(item.seq) > judgeCursor)
      const direct = addressed ? 'addressed' : keyword ? 'keyword' : ''
      let trigger = direct || (fresh.length >= policy.thinkEvery ? 'batch' : '')
      noteGroupPolicy(person, {
        message: true,
        buffered: !trigger,
        addressed,
        keywordHit: Boolean(keyword),
      })
      if (!trigger) {
        this.core.audit('turn.group_buffered', {
          chatId: message.chat.id,
          pending: pending.length,
          fresh: fresh.length,
          thinkEvery: policy.thinkEvery,
        })
        await this.core.save()
        return null
      }
      if (this.judge) {
        let decision = null
        try {
          decision = await this.judge({ conversation, group: person, sender, pending, policy, trigger })
        } catch (error) {
          this.core.audit('turn.group_judge_error', {
            chatId: message.chat.id,
            error: String(error?.message || error).slice(0, 200),
          })
          decision = { wake: true, fallback: true, reason: 'error' }
        }
        const wake = decision?.wake !== false
        noteGroupPolicy(person, {
          judgeCall: true,
          judgeWake: wake,
          judgeSkip: !wake,
          buffered: !wake,
        })
        conversation.lastGroupJudge = {
          at: Date.now(),
          wake,
          trigger,
          reason: String(decision?.reason || '').slice(0, 120),
          batch: pending.length,
          fallback: Boolean(decision?.fallback),
        }
        if (!wake) {
          conversation.groupJudgeSeq = Number(pending[pending.length - 1]?.seq) || judgeCursor
          this.core.audit('turn.group_judge_skip', {
            chatId: message.chat.id,
            trigger,
            pending: pending.length,
            fresh: fresh.length,
            thinkEvery: policy.thinkEvery,
            reason: conversation.lastGroupJudge.reason,
          })
          await this.core.save()
          return null
        }
        if (decision?.fallback) {
          this.core.audit('turn.group_judge_fallback', {
            chatId: message.chat.id,
            reason: conversation.lastGroupJudge.reason,
          })
        }
      }
      groupBatch = pending
      groupTrigger = trigger
    }
    return this.#finishTurn(message, conversation, sender, person, { groupBatch, groupTrigger })
  }

  async #finishTurn(message, conversation, sender, person, { groupBatch = null, groupTrigger = '', groupState = null } = {}) {
    conversation.lastTurnTools = []
    this.turns += 1
    const started = Date.now()
    // With a real agent, text before a tool call is spoken as soon as it lands;
    // the final reply only carries what came after the last tool call.
    const streamed = []
    const onChunk = async (chunk) => {
      const clean = String(chunk || '').trim()
      if (!clean || streamed.includes(clean)) return
      streamed.push(clean)
      await this.core.outbound.say(conversation, [clean]).catch(() => {})
    }
    const reply = await this.brain(message, {
      conversation,
      person,
      sender,
      core: this.core,
      outbound: this.core.outbound,
      onChunk,
      ...(groupBatch ? { batch: groupBatch, trigger: groupTrigger } : {}),
    })
    // Mid-turn text is spoken as it lands. The final reply repeats that text
    // when the last agent step is the one carrying the answer, so anything the
    // person already received must not be sent twice.
    const spoken = streamed.join("\n")
    const texts = normalizeReply(reply).filter((text) => {
      const line = text.trim()
      return line && !streamed.includes(line) && !spoken.includes(line)
    })
    const groupWasReplied = Boolean(texts.length || streamed.length)
    if (groupBatch) {
      const lastBatchSeq = Math.max(
        Number(groupBatch[groupBatch.length - 1]?.seq) || 0,
        groupState ? Number(groupState.steerCursor) || 0 : 0,
      )
      conversation.groupThoughtSeq = lastBatchSeq
      conversation.groupJudgeSeq = lastBatchSeq
      conversation.lastGroupThoughtAt = Date.now()
      noteGroupPolicy(person, {
        thought: true,
        batch: groupBatch.length + (groupState ? Number(groupState.steerCount) || 0 : 0),
        trigger: groupTrigger,
      })
      if (groupState) {
        groupState.bufferedThroughSeq = Math.max(Number(groupState.bufferedThroughSeq) || 0, lastBatchSeq)
        groupState.steerCount = 0
      }
      await this.core.save()
    }
    const finishGroupThought = async () => {
      if (!groupBatch) return
      noteGroupPolicy(person, { replied: groupWasReplied })
      await this.core.save()
    }
    if (!texts.length && streamed.length) {
      this.core.audit('turn.streamed', { chatId: message.chat.id, lines: streamed.length })
      await this.#absorbMemory(conversation, person)
      await finishGroupThought()
      this.#afterTurn(conversation, person, sender)
      return null
    }
    if (!texts.length) {
      this.core.audit('turn.quiet', { chatId: message.chat.id, ms: Date.now() - started })
      // Staying silent is still a turn: memory must not stall on quiet chats.
      await this.#absorbMemory(conversation, person)
      await finishGroupThought()
      this.#afterTurn(conversation, person, sender)
      return null
    }
    await this.core.outbound.typing(conversation, true)
    // A tiny pause reads human: typing, then the line, then the next one.
    // Read per turn: the settings page may change it while the bot runs.
    // `gapMs: 0` from the host/tests means "no pause"; otherwise the settings
    // value is authoritative so the page can retune it while running.
    const raw = this.core.setting('replyDebounceMs')
    const configured = raw === undefined || raw === null || raw === '' ? this.gapMs : Number(raw) || 0
    const gap = this.gapMs === 0 ? 0 : configured
    if (gap) await sleep(Math.min(gap, 3000))
    await this.core.outbound.say(conversation, texts)
    await this.core.outbound.typing(conversation, false)
    this.core.audit('turn.done', { chatId: message.chat.id, lines: texts.length, ms: Date.now() - started })
    await this.#absorbMemory(conversation, person)
    await finishGroupThought()
    this.#afterTurn(conversation, person, sender)
    return texts
  }

  #afterTurn(conversation, person, sender = null) {
    if (!this.evolver?.afterTurn) return
    try {
      Promise.resolve(this.evolver.afterTurn({
        conversation,
        person,
        sender,
        turnInfo: { tools: Array.isArray(conversation.lastTurnTools) ? conversation.lastTurnTools.slice() : [] },
      })).catch((error) => {
        this.logger?.warn?.(`[ouk] evolve: ${error?.message || error}`)
      })
    } catch (error) {
      this.logger?.warn?.(`[ouk] evolve: ${error?.message || error}`)
    }
  }

  #fadeMood(conversation) {
    if (!this.mood?.fade) return
    try {
      const next = this.mood.fade(conversation.mood, conversation.moodAt)
      if (next && next !== conversation.mood) {
        conversation.mood = next
        conversation.moodAt = Date.now()
      }
    } catch {}
  }

  /**
   * Titles and workspace attachment are bookkeeping around the reply. They are
   * best-effort: a broken hook here must never stop a message from being
   * answered (a typo in this path once silenced every turn).
   */
  #refreshMeta(conversation, person) {
    try {
      const sessionId = conversation.agentSessionId
      if (!sessionId) return
      this.core.ensureSessionWorkspace?.(sessionId, conversation.personId)
      this.core.refreshSessionTitle?.(sessionId, {
        kind: conversation.isGroup ? 'group' : person?.isOwner ? 'owner' : 'friend',
        chat: { history: conversation.history },
      })
    } catch (error) {
      this.core.audit?.('meta.refresh_failed', { error: String(error?.message || error) })
    }
  }

  async #absorbMemory(conversation, person = null) {
    if (!this.memory?.absorb) return
    if (this.core.setting('memoryAuto') !== true) return
    // Keep the keeper's window and cap in step with the settings page.
    this.memory.cap = Math.max(200, Number(this.core.setting('memoryChars')) || this.memory.cap)
    this.memory.keep = Math.max(2, Number(this.core.setting('transcriptLimit')) || this.memory.keep)
    try {
      await this.memory.absorb(conversation, person)
    } catch (error) {
      this.logger?.warn?.(`[ouk] memory: ${error?.message || error}`)
    }
  }
}

/** The brain may return a string, an array, or `{ texts }`; null/empty = quiet. */
export function normalizeReply(reply) {
  if (reply === null || reply === undefined) return []
  if (typeof reply === 'string') return reply.trim() ? [reply.trim()] : []
  if (Array.isArray(reply)) {
    return reply
      .map((item) => (item && typeof item === 'object' ? String(item.text ?? '') : String(item ?? '')).trim())
      .filter(Boolean)
  }
  if (Array.isArray(reply.texts)) return normalizeReply(reply.texts)
  if (typeof reply.text === 'string') return normalizeReply(reply.text)
  return []
}
