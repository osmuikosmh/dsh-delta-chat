import fsp from 'node:fs/promises'
import path from 'node:path'
import { appendIncoming } from './history.js'
import { commandCatalog, commandFromText, commandPrefixesFor, parseCommand, resolveCommand, runCommand, runCommandSpec } from './commands.js'
import { ensureGroupPolicy, noteGroupPolicy } from './group-policy.js'
import { latestPersonConversation } from './sessions.js'
import { hasPendingAiHandoff } from './ai-handoff.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// History timestamps are stored in seconds.
const GROUP_REPLY_WINDOW_SECONDS = 10 * 60
const GROUP_STEER_RETRY_MS = 100

function screenFallbackToJudge(decision, entries) {
  return decision?.allow === false
    && decision?.fallback === true
    && !decision?.aborted
    && entries.some((entry) => entry.addressed === true)
}

/**
 * Turns an inbound message into a turn.
 *
 * It is deliberately thin: history, mood fade and memory are bookkeeping, and
 * the actual thinking belongs to a `brain` the caller installs (in production:
 * a DSH subagent; in tests: any async function). Everything it says goes back
 * out through {@link Outbound}, so transports never see core state directly.
 */
export class Engine {
  constructor(core, { brain = null, mood = null, memory = null, evolver = null, judge = null, screen = null, judgeCommand = null, logger, gapMs = 1200 } = {}) {
    this.core = core
    this.brain = brain
    this.mood = mood
    this.memory = memory
    this.evolver = evolver
    this.judge = judge
    this.screen = screen
    this.judgeCommand = judgeCommand
    this.logger = logger
    this.gapMs = gapMs
    /** @type {Map<string, Promise<any>>} one turn at a time per conversation */
    this.queues = new Map()
    /** Turns currently executing, keyed by conversation. */
    this.active = new Map()
    /** Timers and batch cursors for every conversation. */
    this.chatRuntimes = new Map()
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
      if (!conversation) return
      const state = this.#chatRuntime(conversation)
      state.arriving = (Number(state.arriving) || 0) + 1
      const task = conversation.isGroup
        ? this.#receiveGroup(message, conversation, state)
        : this.#receivePrivate(message, conversation, state)
      task
        .catch((error) => {
          this.core.audit('turn.error', { adapterId: message.adapterId, chatId: message.chat.id, error: String(error?.message || error) })
          this.logger?.warn?.(`[ouk] ${conversation.isGroup ? 'group ' : ''}turn: ${error?.message || error}`)
        })
        .finally(() => {
          state.arriving = Math.max(0, (Number(state.arriving) || 0) - 1)
        })
    })
    // Messages that arrived before the core finished loading.
    this.core.flushPendingMessages?.()
  }

  stop() {
    this.unsubscribe?.()
    this.unsubscribe = null
    for (const state of this.chatRuntimes.values()) this.#clearChatTimers(state)
  }

  /** True while a chat has an arrival, timer or active batch in flight. */
  chatBusy(key) {
    const state = this.chatRuntimes.get(key)
    if (!state) return false
    return Boolean(
      state.arriving
      || state.processing
      || state.waitTimer
      || state.steerTimer
      || state.spamTimer
      || state.spamReady
      || state.brainActive
      || state.followupRunning
      || state.pending?.length
    )
  }

  /** Kept for callers that only know group scheduling by its old name. */
  groupBusy(key) {
    return this.chatBusy(key)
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
    for (const [key, state] of [...this.chatRuntimes.entries()]) {
      if (!key.startsWith(prefix)) continue
      this.#clearChatTimers(state)
      this.chatRuntimes.delete(key)
    }
  }

  /** Any queued work for one chat: turns, pipelines or wake-ups. */
  isBusy(key) {
    if (this.queues.has(key) || this.active.has(key)) return true
    return this.chatBusy(key)
  }

  /**
   * A timed message or a free moment came due: the model reads the situation
   * again and decides whether to speak. A free moment is not triggered by an
   * incoming line; a schedule text is context, never an incoming transcript line.
   */
  async wake({ conversationKey, text = '', note = '', free = false, idleMinutes = 0 } = {}) {
    const scheduled = this.core.state.conversations[conversationKey]
    if (!scheduled || !this.brain) return null
    const conversation = latestPersonConversation(this.core, scheduled.personId) || scheduled
    return this.#queueWake(conversation.key, () => this.#performWake(conversation, { text, note, free, idleMinutes }))
  }

  /** Wake exactly the target conversation for an AI-to-AI handoff. */
  async wakeHandoff(conversationKey, handoffId) {
    const conversation = this.core.state.conversations[conversationKey]
    if (!conversation || !this.brain || !handoffId) return null
    return this.#queueWake(conversation.key, () => this.#performWake(conversation, { kind: 'handoff', handoffId }))
  }

  /** Wake-ups are not replies to an arrival, but still line up with a running turn. */
  #queueWake(key, task) {
    const previous = this.queues.get(key) || Promise.resolve()
    const next = previous.catch(() => {}).then(task).finally(() => {
      if (this.queues.get(key) === next) this.queues.delete(key)
    })
    this.queues.set(key, next)
    return next
  }

  async #performWake(conversation, { text = '', note = '', free = false, idleMinutes = 0, kind = free ? 'free' : 'schedule', handoffId = null } = {}) {
    if (kind === 'handoff' && !hasPendingAiHandoff(conversation, handoffId)) return null
    if (this.core.inQuietHours?.()) {
      this.core.audit('wake.quiet-hours', { chatId: conversation.chatId, kind })
      return null
    }
    const person = this.core.person(conversation.personId)
    const started = Date.now()
    const streamed = []
    const onChunk = async (chunk) => {
      const clean = String(chunk || '').trim()
      if (!clean || streamed.includes(clean)) return
      streamed.push(clean)
      await this.core.outbound.say(conversation, [clean]).catch(() => {})
    }
    const prompt = kind === 'free' || kind === 'handoff'
      ? ''
      : `[自定日程] ${String(text || '')}${note ? `\n（备忘：${note}）` : ''}`
    const reply = await this.brain(
      { message: { text: prompt }, personId: conversation.personId },
      {
        conversation,
        person,
        core: this.core,
        outbound: this.core.outbound,
        onChunk,
        wake: true,
        wakeKind: kind,
        idleMinutes: kind === 'free' ? Math.max(0, Number(idleMinutes) || 0) : 0,
      },
    )
    const spoken = streamed.join('\n')
    const texts = normalizeReply(reply).filter((line) => {
      const clean = line.trim()
      return clean && !streamed.includes(clean) && !spoken.includes(clean)
    })
    const files = Array.isArray(reply?.files) ? reply.files : []
    if (!texts.length && !files.length) {
      if (streamed.length) {
        if (kind === 'free') this.#markProactive(conversation)
        this.core.audit('wake.streamed', { chatId: conversation.chatId, kind, lines: streamed.length, ms: Date.now() - started })
        return streamed
      }
      this.core.audit('wake.quiet', { chatId: conversation.chatId, kind, ms: Date.now() - started })
      return null
    }
    if (texts.length) await this.core.outbound.say(conversation, texts)
    if (files.length) await this.#sendReplyFiles(conversation, person, files)
    if (kind === 'free') this.#markProactive(conversation)
    this.core.audit('wake.done', { chatId: conversation.chatId, kind, lines: streamed.length + texts.length, ms: Date.now() - started })
    return texts.length ? texts : streamed
  }

  #markProactive(conversation) {
    conversation.lastProactiveAt = Date.now()
    this.core.save().catch(() => {})
  }

  /** A turn must never wedge its conversation: a transport can be detached
   *  mid-await, and then nothing would ever resolve. */
  #limitMs() {
    const seconds = Number(this.core.setting('agentTimeoutSeconds'))
    return Math.max(60_000, (Number.isFinite(seconds) && seconds > 0 ? seconds : 300) * 1000 + 30_000)
  }

  #chatRuntime(conversation) {
    const key = conversation.key
    let state = this.chatRuntimes.get(key)
    if (!state) {
      state = {
        arriving: 0,
        waitTimer: null,
        steerTimer: null,
        spamTimer: null,
        spamReady: false,
        spamReason: '',
        processing: false,
        lastMessage: null,
        bufferedThroughSeq: Math.max(Number(conversation.groupThoughtSeq) || 0, Number(conversation.groupJudgeSeq) || 0),
        steerCursor: 0,
        steerCount: 0,
        phase: null,
        brainActive: false,
        evalController: null,
        evalDirty: false,
        followupCursor: 0,
        followupRunning: false,
        pending: [],
        approvedTrigger: '',
      }
      this.chatRuntimes.set(key, state)
    }
    return state
  }

  #clearChatTimers(state) {
    for (const name of ['waitTimer', 'steerTimer', 'spamTimer']) {
      if (!state?.[name]) continue
      clearTimeout(state[name])
      state[name] = null
    }
    if (state?.evalController) {
      state.evalController.abort()
      state.evalController = null
    }
    if (state) {
      state.evalDirty = false
      state.brainActive = false
      state.phase = null
      state.spamReady = false
      state.spamReason = ''
    }
  }

  #waitMs(key) {
    const value = this.core.setting(key)
    const seconds = value === undefined || value === null || value === '' ? 5 : Number(value)
    if (!Number.isFinite(seconds)) return 5000
    return Math.min(120_000, Math.max(0, Math.round(seconds * 1000)))
  }

  #mentionsBotName(text) {
    const name = String(this.core.displayName?.() || '').trim().toLowerCase()
    if (!name) return false
    return String(text || '').toLowerCase().includes(name)
  }

  #groupReplyToBot(conversation, fresh) {
    const first = fresh?.[0]
    if (!first) return false
    const firstSeq = Number(first.seq)
    if (!Number.isFinite(firstSeq)) return false
    let previous = null
    for (const item of conversation.history || []) {
      const seq = Number(item.seq)
      if (!Number.isFinite(seq) || seq >= firstSeq) continue
      if (!previous || seq > Number(previous.seq)) previous = item
    }
    if (!previous || previous.role !== 'me') return false
    const gap = Number(first.ts) - Number(previous.ts)
    if (!Number.isFinite(gap)) return true
    return gap >= 0 && gap <= GROUP_REPLY_WINDOW_SECONDS
  }

  async #receiveGroup(message, conversation, state) {
    const sender = this.core.person(message.personId)
    const person = this.core.person(conversation.personId)
    if (await this.#consumeInteraction(conversation, message, sender)) return null
    if (message.message.attachments?.length) {
      if (message.personId && message.personId !== conversation.personId) {
        await this.core.landAttachments({
          attachments: message.message.attachments.map((item) => ({ ...item, removeAfterLand: false })),
        }, message.personId)
      }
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
    if (state.spamTimer) {
      this.#holdGroupSpam(conversation, state, state.spamReason)
      return
    }
    if (state.spamReady) {
      if (state.processing) {
        state.spamReady = false
        this.#holdGroupSpam(conversation, state, state.spamReason)
        return
      }
      state.spamReady = false
      this.#kickGroupPipeline(conversation, state, { skipFilters: true, spamWake: true })
      return
    }
    if (state.processing) {
      this.#scheduleGroupSteer(conversation, state)
      return
    }
    if (state.waitTimer || state.steerTimer) return
    this.#kickGroupPipeline(conversation, state, {})
  }

  #holdGroupSpam(conversation, state, reason = '') {
    const waitMs = this.#waitMs('groupWaitSeconds')
    state.spamReason = String(reason || state.spamReason || '').slice(0, 120)
    state.spamReady = false
    if (state.spamTimer) clearTimeout(state.spamTimer)
    state.spamTimer = setTimeout(() => {
      state.spamTimer = null
      const cursor = Number(conversation.groupThoughtSeq) || 0
      const hasPending = (conversation.history || []).some((item) => (
        item.role === 'friend' && Number(item.seq) > cursor
      ))
      if (!hasPending) {
        state.spamReady = false
        state.spamReason = ''
        return
      }
      if (state.processing || state.brainActive) {
        state.spamReady = true
        this.core.audit('turn.group_spam_ready', { chatId: conversation.chatId })
        return
      }
      state.spamReady = false
      this.core.audit('turn.group_spam_wake', { chatId: conversation.chatId, waitMs, reason: state.spamReason })
      this.#kickGroupPipeline(conversation, state, { skipFilters: true, spamWake: true })
    }, waitMs)
    state.spamTimer.unref?.()
    this.core.audit('turn.group_spam_hold', {
      chatId: conversation.chatId,
      waitMs,
      reason: state.spamReason,
    })
  }

  #kickGroupPipeline(conversation, state, { skipFilters = false, freshAfter = null, noWait = false, spamWake = false } = {}) {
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
        return await Promise.race([this.#groupPipeline(conversation, state, { skipFilters, freshAfter, noWait, spamWake }), timeout])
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
      state.phase = null
      state.brainActive = false
      if (state.evalController) {
        state.evalController.abort()
        state.evalController = null
      }
      state.evalDirty = false
      if (this.queues.get(key) === next) this.queues.delete(key)
      const judgeCursor = Number(conversation.groupJudgeSeq) || 0
      const hasFresh = (conversation.history || []).some((item) => item.role === 'friend' && Number(item.seq) > judgeCursor)
      if (!hasFresh) {
        state.spamReady = false
        state.spamReason = ''
      } else if (!state.spamTimer) {
        this.#scheduleGroupWindow(conversation, state)
      }
    })
    this.queues.set(key, next)
    return next
  }

  #scheduleGroupSteer(conversation, state) {
    if (state.brainActive) {
      this.#scheduleGroupFollowup(conversation, state)
      return
    }
    if (state.evalController) {
      state.evalDirty = true
      state.evalController.abort()
    }
  }

  #scheduleGroupFollowup(conversation, state) {
    if (!state.brainActive) return
    if (state.followupRunning) {
      state.evalDirty = true
      state.evalController?.abort()
      return
    }
    this.#runGroupFollowups(conversation, state).catch((error) => {
      this.core.audit('turn.group_followup_error', {
        adapterId: conversation.adapterId,
        chatId: conversation.chatId,
        error: String(error?.message || error).slice(0, 200),
      })
      this.logger?.warn?.(`[ouk] group follow-up: ${error?.message || error}`)
    })
  }

  async #runGroupFollowups(conversation, state) {
    if (state.followupRunning) return
    state.followupRunning = true
    try {
      while (state.brainActive) {
        const person = this.core.person(conversation.personId)
        if (!person || person.kind !== 'group') break
        const policy = ensureGroupPolicy(person)
        if (!policy) break
        const cursor = Number(state.followupCursor) || 0
        const entries = (conversation.history || []).filter((item) => item.role === 'friend' && Number(item.seq) > cursor)
        if (!entries.length) break
        const latest = entries[entries.length - 1]
        const lastSeq = Number(latest?.seq) || cursor
        const sender = latest?.personId ? this.core.person(latest.personId) : null
        const controller = new AbortController()
        state.evalController = controller
        state.evalDirty = false
        let screenDecision = { allow: true }
        let decision = { wake: true }
        try {
          if (this.screen) {
            try {
              screenDecision = await this.screen({
                conversation,
                group: person,
                sender,
                pending: entries,
                policy,
                trigger: 'followup',
                followup: true,
                signal: controller.signal,
              })
            } catch (error) {
              if (!state.evalDirty && !controller.signal.aborted) {
                this.core.audit('turn.group_screen_error', {
                  chatId: conversation.chatId,
                  error: String(error?.message || error).slice(0, 200),
                  followup: true,
                })
                screenDecision = { allow: false, fallback: true, reason: 'error' }
              }
            }
            if (state.evalDirty) continue
            if (!state.brainActive || controller.signal.aborted) break
            if (screenDecision?.spam === true) {
              state.followupCursor = Math.max(Number(state.followupCursor) || 0, lastSeq)
              this.#holdGroupSpam(conversation, state, screenDecision.reason)
              continue
            }
            if (screenFallbackToJudge(screenDecision, entries)) {
              this.core.audit('turn.group_screen_fallback', {
                chatId: conversation.chatId,
                trigger: 'followup',
                pending: entries.length,
                fresh: entries.length,
                reason: String(screenDecision.reason || '').slice(0, 120),
                addressed: true,
              })
            } else if (screenDecision?.allow === false) {
              state.followupCursor = lastSeq
              conversation.groupJudgeSeq = Math.max(Number(conversation.groupJudgeSeq) || 0, lastSeq)
              this.core.audit('turn.group_screen_skip', {
                chatId: conversation.chatId,
                trigger: 'followup',
                pending: entries.length,
                fresh: entries.length,
                reason: String(screenDecision.reason || '').slice(0, 120),
                fallback: Boolean(screenDecision.fallback),
              })
              await this.core.save()
              continue
            }
          }
          if (state.evalDirty) continue
          if (!state.brainActive || controller.signal.aborted) break
          if (this.judge) {
            try {
              decision = await this.judge({
                conversation,
                group: person,
                sender,
                pending: entries,
                policy,
                trigger: 'followup',
                followup: true,
                signal: controller.signal,
              })
            } catch (error) {
              if (!state.evalDirty && !controller.signal.aborted) {
                this.core.audit('turn.group_judge_error', {
                  chatId: conversation.chatId,
                  error: String(error?.message || error).slice(0, 200),
                  followup: true,
                })
                decision = { wake: true, fallback: true, reason: 'error' }
              }
            }
            if (state.evalDirty) continue
            if (!state.brainActive || controller.signal.aborted) break
          }
          const wake = decision?.wake !== false
          noteGroupPolicy(person, { judgeCall: true, judgeWake: wake, judgeSkip: !wake })
          conversation.lastGroupJudge = {
            at: Date.now(),
            wake,
            trigger: 'followup',
            reason: String(decision?.reason || '').slice(0, 120),
            batch: entries.length,
            fallback: Boolean(decision?.fallback),
          }
          if (!wake) {
            state.followupCursor = lastSeq
            conversation.groupJudgeSeq = Math.max(Number(conversation.groupJudgeSeq) || 0, lastSeq)
            this.core.audit('turn.group_judge_skip', {
              chatId: conversation.chatId,
              trigger: 'followup',
              pending: entries.length,
              fresh: entries.length,
              reason: conversation.lastGroupJudge.reason,
            })
            await this.core.save()
            continue
          }
          if (decision?.fallback) {
            this.core.audit('turn.group_judge_fallback', {
              chatId: conversation.chatId,
              trigger: 'followup',
              reason: conversation.lastGroupJudge.reason,
            })
          }
          if (!state.brainActive) break
          const text = this.#groupSteerText(entries)
          let steered = false
          while (state.brainActive) {
            try {
              steered = Boolean(this.brain?.steer?.({
                message: { text },
                personId: latest?.personId ?? null,
              }, {
                conversation,
                person,
                sender,
                core: this.core,
                outbound: this.core.outbound,
              }))
            } catch (error) {
              this.core.audit('turn.group_steer_failed', { chatId: conversation.chatId, error: String(error?.message || error).slice(0, 200) })
              steered = false
            }
            if (steered) break
            await sleep(GROUP_STEER_RETRY_MS)
          }
          if (!steered) break
          state.steerCursor = Math.max(Number(state.steerCursor) || 0, lastSeq)
          state.steerCount = (Number(state.steerCount) || 0) + entries.length
          state.followupCursor = lastSeq
          this.core.audit('turn.group_steer', {
            chatId: conversation.chatId,
            count: entries.length,
            seq: state.steerCursor,
            chars: text.length,
            judged: true,
          })
        } finally {
          if (state.evalController === controller) state.evalController = null
        }
      }
    } finally {
      state.followupRunning = false
      if (state.brainActive) {
        const cursor = Number(state.followupCursor) || 0
        if ((conversation.history || []).some((item) => item.role === 'friend' && Number(item.seq) > cursor)) {
          this.#scheduleGroupFollowup(conversation, state)
        }
      }
    }
  }

  #groupSteerText(entries) {
    const lines = entries.map((entry) => {
      const name = entry.name || '群成员'
      const toYou = entry.addressed === true ? ' (to you)' : ''
      const text = String(entry.text || '').trim() || '[非文字消息]'
      const files = (Array.isArray(entry.attachments) ? entry.attachments : [])
        .map((file) => {
          const value = String(file?.name || file?.path || '')
          if (!value) return ''
          return `inbox/${path.basename(value)}`
        })
        .filter(Boolean)
      const fileLine = files.length ? `\n  (files: ${files.join(', ')})` : ''
      return `- ${name}${toYou}: ${text}${fileLine}`
    })
    return `[Group follow-up batch] ${entries.length} new message(s) arrived while you were working. Check these together with your current reply; do not answer the same thing twice:\n${lines.join('\n')}`
  }

  async #finishApprovedGroupBatch(conversation, state, person, pending, freshAfter, trigger) {
    if (freshAfter === null || freshAfter === undefined) return null
    const approvedBatch = (pending || []).filter((item) => Number(item.seq) <= Number(freshAfter))
    if (!approvedBatch.length) return null
    const activeMessage = state.lastMessage
    if (!activeMessage) return null
    const lastApproved = approvedBatch[approvedBatch.length - 1]
    const sender = this.core.person(lastApproved?.personId) || this.core.person(activeMessage.personId) || null
    const lastSeq = (pending || []).reduce((max, item) => Math.max(max, Number(item.seq) || 0), Number(freshAfter) || 0)
    conversation.groupJudgeSeq = Math.max(Number(conversation.groupJudgeSeq) || 0, lastSeq)
    state.approvedTrigger = ''
    state.approvedSeq = 0
    state.steerCursor = lastSeq
    state.steerCount = 0
    state.phase = 'brain'
    state.brainActive = true
    state.followupCursor = Math.max(lastSeq, Number(conversation.groupJudgeSeq) || 0)
    state.followupRunning = false
    state.evalDirty = false
    return this.#finishTurn(activeMessage, conversation, sender, person, {
      groupBatch: approvedBatch,
      groupTrigger: trigger,
      groupState: state,
    })
  }

  async #groupPipeline(conversation, state, { skipFilters = false, freshAfter = null, noWait = false, spamWake = false } = {}) {
    const person = this.core.person(conversation.personId)
    if (!person || person.kind !== 'group') return null
    const policy = ensureGroupPolicy(person)
    if (!policy) return null
    while (true) {
      const cursor = Number(conversation.groupThoughtSeq) || 0
      const judgeRaw = conversation.groupJudgeSeq
      const judgeCursor = judgeRaw === undefined || judgeRaw === null ? cursor : Number(judgeRaw) || 0
      if (judgeRaw === undefined || judgeRaw === null) conversation.groupJudgeSeq = judgeCursor
      const pending = (conversation.history || []).filter((item) => item.role === 'friend' && Number(item.seq) > cursor)
      if (!pending.length) return null
      if (skipFilters) {
        const activeMessage = state.lastMessage
        if (!activeMessage) return null
        const sender = this.core.person(activeMessage.personId) || null
        const lastBatchSeq = Number(pending[pending.length - 1]?.seq) || 0
        const trigger = spamWake ? 'spam' : (state.approvedTrigger || 'message')
        state.approvedTrigger = ''
        state.approvedSeq = 0
        state.spamReason = ''
        state.steerCursor = lastBatchSeq
        state.steerCount = 0
        state.phase = 'brain'
        state.brainActive = true
        state.followupCursor = Math.max(lastBatchSeq, Number(conversation.groupJudgeSeq) || 0)
        state.followupRunning = false
        state.evalDirty = false
        return this.#finishTurn(activeMessage, conversation, sender, person, {
          groupBatch: pending,
          groupTrigger: trigger,
          groupState: state,
        })
      }
      const freshBase = freshAfter === null ? judgeCursor : Math.max(judgeCursor, Number(freshAfter) || 0)
      const fresh = pending.filter((item) => Number(item.seq) > freshBase)
      if (!fresh.length) return null
      const addressed = fresh.some((item) => item.addressed === true)
      const nameMention = fresh.some((item) => this.#mentionsBotName(item.text))
      const mentionsOther = fresh.some((item) => (Array.isArray(item.mentions) ? item.mentions : [])
        .some((mention) => mention && mention.isSelf !== true))
      const replyToBot = !addressed && !mentionsOther && this.#groupReplyToBot(conversation, fresh)
      const trigger = addressed ? 'addressed' : replyToBot ? 'reply' : nameMention ? 'name' : 'message'
      const lastFreshSeq = Number(fresh[fresh.length - 1]?.seq) || judgeCursor
      const activeMessage = state.lastMessage
      if (!activeMessage) return null
      const sender = this.core.person(activeMessage.personId) || null
      const lastBatchSeq = Number(pending[pending.length - 1]?.seq) || 0
      state.steerCursor = lastBatchSeq
      state.steerCount = 0
      state.phase = 'evaluating'
      const controller = new AbortController()
      state.evalController = controller
      state.evalDirty = false
      let screenDecision = { allow: true }
      let decision = { wake: true }
      try {
        if (this.screen) {
          try {
            screenDecision = await this.screen({
              conversation,
              group: person,
              sender,
              pending: fresh,
              policy,
              trigger,
              followup: false,
              signal: controller.signal,
            })
          } catch (error) {
            if (!state.evalDirty && !controller.signal.aborted) {
              this.core.audit('turn.group_screen_error', {
                chatId: conversation.chatId,
                error: String(error?.message || error).slice(0, 200),
                followup: false,
              })
              screenDecision = { allow: false, fallback: true, reason: 'error' }
            }
          }
          if (state.evalDirty) continue
          if (controller.signal.aborted) return null
          if (screenDecision?.spam === true) {
            this.#holdGroupSpam(conversation, state, screenDecision.reason)
            return null
          }
          if (screenFallbackToJudge(screenDecision, fresh)) {
            this.core.audit('turn.group_screen_fallback', {
              chatId: conversation.chatId,
              trigger,
              pending: pending.length,
              fresh: fresh.length,
              reason: String(screenDecision.reason || '').slice(0, 120),
              addressed: true,
            })
          } else if (screenDecision?.allow === false) {
            const unseen = fresh.filter((item) => Number(item.seq) > (Number(state.bufferedThroughSeq) || 0))
            if (unseen.length) {
              noteGroupPolicy(person, { buffered: unseen.length })
              state.bufferedThroughSeq = Math.max(Number(state.bufferedThroughSeq) || 0, lastFreshSeq)
            }
            conversation.groupJudgeSeq = Number(pending[pending.length - 1]?.seq) || judgeCursor
            this.core.audit('turn.group_screen_skip', {
              chatId: conversation.chatId,
              trigger,
              pending: pending.length,
              fresh: fresh.length,
              reason: String(screenDecision.reason || '').slice(0, 120),
              fallback: Boolean(screenDecision.fallback),
            })
            await this.core.save()
            if (state.evalDirty) continue
            const preserved = await this.#finishApprovedGroupBatch(
              conversation, state, person, pending, freshAfter, state.approvedTrigger || 'message',
            )
            if (preserved) return preserved
            return null
          }
        }
        if (state.evalDirty) continue
        if (controller.signal.aborted) return null
        if (this.judge) {
          try {
            decision = await this.judge({
              conversation,
              group: person,
              sender,
              pending,
              policy,
              trigger,
              followup: false,
              signal: controller.signal,
            })
          } catch (error) {
            if (!state.evalDirty && !controller.signal.aborted) {
              this.core.audit('turn.group_judge_error', {
                chatId: conversation.chatId,
                error: String(error?.message || error).slice(0, 200),
                followup: false,
              })
              decision = { wake: true, fallback: true, reason: 'error' }
            }
          }
          if (state.evalDirty) continue
          if (controller.signal.aborted) return null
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
              reason: conversation.lastGroupJudge.reason,
            })
            await this.core.save()
            if (state.evalDirty) continue
            const preserved = await this.#finishApprovedGroupBatch(
              conversation, state, person, pending, freshAfter, state.approvedTrigger || 'message',
            )
            if (preserved) return preserved
            return null
          }
          if (decision?.fallback) {
            this.core.audit('turn.group_judge_fallback', {
              chatId: conversation.chatId,
              reason: conversation.lastGroupJudge.reason,
            })
          }
        }
        if (state.evalDirty) continue
        const waitMs = this.#waitMs('groupWaitSeconds')
        if (waitMs > 0 && !noWait) {
          state.phase = 'waiting'
          state.approvedTrigger = trigger
          state.approvedSeq = lastBatchSeq
          if (!state.waitTimer) {
            state.waitTimer = setTimeout(() => {
              state.waitTimer = null
              const approvedSeq = Number(state.approvedSeq) || 0
              const latestSeq = (conversation.history || []).reduce((max, item) => (
                item.role === 'friend' ? Math.max(max, Number(item.seq) || 0) : max
              ), 0)
              const hasInterjection = latestSeq > approvedSeq
              const filter = hasInterjection && Boolean(this.screen || this.judge)
              this.#kickGroupPipeline(conversation, state, filter
                ? { freshAfter: approvedSeq, noWait: true }
                : { skipFilters: true })
            }, waitMs)
            state.waitTimer.unref?.()
            this.core.audit('turn.group_wait', {
              chatId: conversation.chatId,
              waitMs,
              pending: pending.length,
              trigger,
            })
          }
          await this.core.save()
          return null
        }
        state.approvedTrigger = ''
        state.approvedSeq = 0
        state.phase = 'brain'
        state.brainActive = true
        state.followupCursor = Math.max(lastBatchSeq, Number(conversation.groupJudgeSeq) || 0)
        state.followupRunning = false
        state.evalDirty = false
        return this.#finishTurn(activeMessage, conversation, sender, person, {
          groupBatch: pending,
          groupTrigger: trigger,
          groupState: state,
        })
      } finally {
        if (state.evalController === controller) state.evalController = null
        if (state.phase === 'evaluating') state.phase = null
      }
    }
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

  async #receivePrivate(message, conversation, state) {
    const sender = this.core.person(message.personId)
    const person = sender
    if (await this.#consumeInteraction(conversation, message, sender)) return null
    if (message.message.attachments?.length) {
      message.message.attachments = await this.core.landAttachments(message.message, message.personId)
    }
    const handled = await runCommand(this.core, { conversation, person: sender, text: message.message.text })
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
    if (incoming) state.pending.push(incoming)
    state.lastMessage = message
    this.#schedulePrivateWindow(conversation, state)
    return incoming
  }

  #schedulePrivateWindow(conversation, state) {
    if (state.waitTimer || state.steerTimer) return
    const waitMs = this.#waitMs('groupWaitSeconds')
    if (waitMs <= 0) {
      this.#deliverPrivateBatch(conversation, state)
      return
    }
    state.waitTimer = setTimeout(() => {
      state.waitTimer = null
      this.#deliverPrivateBatch(conversation, state)
    }, waitMs)
    state.waitTimer.unref?.()
    this.core.audit('turn.private_wait', { chatId: conversation.chatId, waitMs, pending: state.pending.length })
  }

  #deliverPrivateBatch(conversation, state) {
    if (!state.pending.length) return
    if (state.brainActive) {
      if (state.pending.some((entry) => entry.attachments?.length)) return
      const batch = state.pending.slice()
      const last = batch[batch.length - 1]
      const sender = this.core.person(last?.personId)
      const text = batch.map((entry) => String(entry.text || '').trim() || '[非文字消息]').join('\n')
      let steered = false
      try {
        steered = Boolean(this.brain?.steer?.({
          message: { text },
          personId: last?.personId ?? null,
        }, {
          conversation,
          person: sender,
          sender,
          core: this.core,
          outbound: this.core.outbound,
        }))
      } catch (error) {
        this.core.audit('turn.steer_failed', { chatId: conversation.chatId, error: String(error?.message || error).slice(0, 200) })
      }
      if (!steered) return
      state.pending.splice(0, batch.length)
      this.core.audit('turn.steer', {
        chatId: conversation.chatId,
        messageId: last?.messageId ?? null,
        chars: text.length,
        seq: last?.seq ?? null,
        count: batch.length,
      })
      return
    }
    if (state.processing) return
    this.#kickPrivateTurn(conversation, state)
  }

  #kickPrivateTurn(conversation, state) {
    if (state.processing || state.brainActive) return null
    const batch = state.pending.splice(0)
    if (!batch.length) return null
    const message = state.lastMessage
    if (!message) {
      state.pending.unshift(...batch)
      return null
    }
    const sender = this.core.person(message.personId)
    const person = sender
    if (!this.brain) {
      this.core.audit('turn.skipped', { reason: 'no-brain', chatId: message.chat.id })
      return null
    }
    state.processing = true
    const key = conversation.key
    const previous = this.queues.get(key) || Promise.resolve()
    const limit = this.#limitMs()
    const next = previous.catch(() => {}).then(async () => {
      this.active.set(key, message)
      state.phase = 'brain'
      state.brainActive = true
      let timer = null
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('turn timeout')), limit)
        timer.unref?.()
      })
      try {
        return await Promise.race([
          this.#finishTurn(message, conversation, sender, person, { batch, trigger: 'message' }),
          timeout,
        ])
      } finally {
        clearTimeout(timer)
        if (this.active.get(key) === message) this.active.delete(key)
      }
    }).catch((error) => {
      this.core.audit('turn.error', { adapterId: message.adapterId, chatId: message.chat.id, error: String(error?.message || error) })
      this.logger?.warn?.(`[ouk] turn: ${error?.message || error}`)
      return null
    }).finally(() => {
      state.processing = false
      if (state.phase === 'brain') state.phase = null
      state.brainActive = false
      if (this.queues.get(key) === next) this.queues.delete(key)
      if (state.pending.length) this.#schedulePrivateWindow(conversation, state)
    })
    this.queues.set(key, next)
    return next
  }

  async #consumeInteraction(conversation, message, sender) {
    const interactions = this.core.interactions
    if (!interactions?.has?.(conversation.key)) return false
    if (message.message.attachments?.length) return false
    const text = String(message.message.text || '').trim()
    if (!text) return false
    const kind = interactions.pendingKind?.(conversation.key) || null
    const handled = await interactions.consume(conversation, { text, sender, message })
    if (!handled) return false
    appendIncoming(conversation, message.message, sender)
    this.#refreshMeta(conversation, message.personId && message.personId === conversation.personId ? sender : this.core.person(conversation.personId))
    if (message.message.id !== null && message.message.id !== undefined) {
      await this.core.outbound.read(conversation, [message.message.id])
    }
    this.#fadeMood(conversation)
    await this.core.save()
    this.core.audit('interaction.reply', { chatId: message.chat.id, kind })
    return true
  }

  async #finishTurn(message, conversation, sender, person, { groupBatch = null, groupTrigger = '', groupState = null, batch = null, trigger = '' } = {}) {
    conversation.lastTurnTools = []
    this.turns += 1
    const chatBatch = groupBatch || batch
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
    let reply = null
    try {
      reply = await this.brain(message, {
        conversation,
        person,
        sender,
        core: this.core,
        outbound: this.core.outbound,
        onChunk,
        ...(chatBatch ? { batch: chatBatch, trigger: groupTrigger || trigger } : {}),
      })
    } finally {
      if (groupState) {
        groupState.brainActive = false
        if (groupState.phase === 'brain') groupState.phase = null
        if (groupState.evalController) {
          groupState.evalController.abort()
          groupState.evalController = null
        }
      }
    }
    const replyFiles = Array.isArray(reply?.files) ? reply.files : []
    let filesSent = 0
    const sendFiles = async () => {
      if (filesSent || !replyFiles.length) return filesSent
      filesSent = await this.#sendReplyFiles(conversation, person, replyFiles)
      if (filesSent) this.core.audit('turn.files', { chatId: message.chat.id, count: filesSent })
      return filesSent
    }
    // Mid-turn text is spoken as it lands. The final reply repeats that text
    // when the last agent step is the one carrying the answer, so anything the
    // person already received must not be sent twice.
    const spoken = streamed.join("\n")
    const texts = normalizeReply(reply).filter((text) => {
      const line = text.trim()
      return line && !streamed.includes(line) && !spoken.includes(line)
    })
    let groupWasReplied = Boolean(texts.length || streamed.length)
    if (groupBatch) {
      const lastBatchSeq = Math.max(
        Number(groupBatch[groupBatch.length - 1]?.seq) || 0,
        groupState ? Number(groupState.steerCursor) || 0 : 0,
      )
      conversation.groupThoughtSeq = lastBatchSeq
      conversation.groupJudgeSeq = Math.max(Number(conversation.groupJudgeSeq) || 0, lastBatchSeq)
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
      await sendFiles()
      groupWasReplied = groupWasReplied || filesSent > 0
      this.core.audit('turn.streamed', { chatId: message.chat.id, lines: streamed.length })
      await this.#absorbMemory(conversation, person)
      await finishGroupThought()
      this.#afterTurn(conversation, person, sender)
      return null
    }
    if (!texts.length) {
      await sendFiles()
      groupWasReplied = groupWasReplied || filesSent > 0
      if (!filesSent) {
        this.core.audit('turn.quiet', { chatId: message.chat.id, ms: Date.now() - started })
      }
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
    await sendFiles()
    await this.core.outbound.typing(conversation, false)
    this.core.audit('turn.done', { chatId: message.chat.id, lines: texts.length, ms: Date.now() - started })
    await this.#absorbMemory(conversation, person)
    await finishGroupThought()
    this.#afterTurn(conversation, person, sender)
    return texts
  }

  async #sendReplyFiles(conversation, person, files) {
    const personId = conversation.personId || person?.id || person?.personId
    return this.core.outbound.sendWorkspaceFiles(conversation, files, { personId })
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
