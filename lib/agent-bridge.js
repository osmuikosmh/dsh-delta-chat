import { randomUUID } from 'node:crypto'

/**
 * Read an optional DSH service through the registry instead of `ctx.name`.
 * Cordis throws "cannot get property ... without inject" when a plugin
 * touches a service it did not declare, so shared helpers stay inject-safe.
 */
export function serviceOf(ctx, name) {
  // Some services are Cordis decorators (reachable as ctx.workspaceRegistry)
  // and are not resolvable through ctx.get(name); try both spellings.
  try {
    const direct = ctx?.[name]
    if (direct !== undefined && direct !== null) return direct
  } catch {}
  try {
    return ctx?.get?.(name)
  } catch {
    return undefined
  }
}

function userMessage(text) {
  return Object.freeze({
    id: `ouk-${randomUUID()}`,
    role: 'user',
    content: Object.freeze([{ type: 'text', text: String(text) }]),
    source: Object.freeze({ kind: 'user' }),
  })
}

function textBlocks(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

const activeBridges = new Map()

/**
 * Stop the running Ouk chat turn owned by this DSH session, if any.
 * Returns `ended`, `empty` (nothing was sent yet, so refuse the early call) or
 * `missing` (this session does not belong to a chat turn).
 */
export function endAgentTurn(sessionId, reason = 'done') {
  const bridge = activeBridges.get(String(sessionId || ''))
  if (!bridge) return 'missing'
  const sentByTool = (bridge.toolCalls || []).some((call) => call.name === 'ouk_say' || call.name === 'ouk_send_file')
  if (!bridge.midDelivered && !bridge.delivered && !sentByTool) return 'empty'
  bridge.endTurn(reason)
  return 'ended'
}

/** Mark that a tool sent something into the chat during this turn. */
export function noteAgentDelivery(sessionId) {
  const bridge = activeBridges.get(String(sessionId || ''))
  if (!bridge) return false
  bridge.delivered += 1
  return true
}

/**
 * A background DSH Agent owned by the Ouk core.
 *
 * A bare `ctx.tools.execute` call has no session, cwd, approval, or sandbox
 * context, so shell/file tools would be unreliable. Running a real Agent gives
 * each conversation the same tool surface and execution
 * environment as the Web GUI - inside a system-prompt scope the plugin owns.
 *
 * The bridge is created when the service needs it and disposed when the
 * service stops, so no agent outlives the chat service.
 */
/** Read the `kind` argument of a ouk_note call, whatever shape it came in. */
function noteKind(args) {
  if (!args) return ''
  if (typeof args === 'object') return String(args.kind || '')
  try {
    const parsed = JSON.parse(String(args))
    return String(parsed?.kind || '')
  } catch {
    return /"kind"\s*:\s*"([^"]+)"/.exec(String(args))?.[1] || ''
  }
}

export class AgentBridge {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.logger = options.logger
    this.cwd = options.cwd
    this.workspaceTitle = options.workspaceTitle || ''
    this.workspaceId = undefined
    this.workspaceError = ''
    this.onWorkspaceError = options.onWorkspaceError || null
    this.maxTokens = options.maxTokens
    this.timeoutMs = options.timeoutMs || 10 * 60_000
    this.sessionPrefix = options.sessionPrefix || 'ouk'
    this.permissions = options.permissions || 'danger-full-access'
    this.approvalPolicy = options.approvalPolicy || null
    /** Agent preset to mount; empty means the deployment default preset. */
    this.presetSource = typeof options.preset === 'function' ? options.preset : null
    this.preset = this.presetSource ? '' : (options.preset || '')
    this.presetRegistry = typeof options.presetRegistry === 'function' ? options.presetRegistry : null
    this.presetChoice = undefined
    /**
     * Model selection inherited from the session that started the service.
     * Falls back to the deployment default when absent.
     */
    this.selection = options.selection || null
    /**
     * Full system prompt for this agent: a string, or a function evaluated at
     * creation time (so edited prompt files are picked up for new agents).
     */
    this.systemPrompt = options.systemPrompt ?? ''
    /**
     * Extra setup for the scoped agent context: tool restrictions/guards and
     * anything else that must exist before the agent is published.
     */
    this.setup = options.setup ?? null
    /** Called with the new session id whenever an agent is (re)created. */
    this.onSession = options.onSession ?? null
    this.onRotate = options.onRotate ?? null
    this.onResume = options.onResume ?? null
    /** Session to continue (from the last run) instead of minting a new one. */
    this.resumeId = options.resumeId || null
    this.resumeTurns = Number(options.resumeTurns) || 0
    /** Called after each turn with the running turn count, so it can be persisted. */
    this.onTurns = options.onTurns ?? null
    /** Called with a mid-turn reply text once the step after it has started. */
    this.onMidText = options.onMidText ?? null
    this.topicJudge = options.topicJudge ?? null
    this.lastAskEndedAt = 0
    /** Recycle the agent session after this many replies, so its context cannot grow. */
    // 0 (or anything non-positive) means the session is never rotated.
    const turns = Number(options.sessionTurns)
    /** Negative config = let the model decide until the hard limit is reached. */
    this.autoRotate = Number.isFinite(turns) && turns < 0
    /** Utility agents (translate / judge / title) live outside any workspace. */
    this.grouped = options.grouped !== false
    this.sessionTurns = this.autoRotate
      ? Math.abs(turns)
      : turns > 0 ? turns : turns === 0 ? Infinity : 20
    /** Recent user topics, used by the "unrelated message" rotation check. */
    this.recentTopics = []
    // A stable prompt fingerprint lets a session survive clock changes in the
    // rendered prompt; otherwise every minute looked like an edit.
    this.systemKey = typeof options.systemKey === 'function' ? options.systemKey : null
    this.turns = 0
    this.systemTextSnapshot = ''
    this.handle = null
    this.agent = null
    this.unsubscribe = null
    this.sessionId = null
    this.lastText = ''
    this.midDelivered = 0
    /** Messages that actually reached the chat this turn (set by the service). */
    this.delivered = 0
    this.turnEnded = false
    this.toolCalls = []
    /** True from the moment a turn is submitted until its idle event. */
    this.busy = false
  }

  get ready() {
    return Boolean(this.agent)
  }

  #systemText() {
    const value = typeof this.systemPrompt === 'function' ? this.systemPrompt() : this.systemPrompt
    return String(value || '').trim()
  }

  #selection() {
    if (typeof this.selection === 'function') {
      try {
        const live = this.selection()
        if (live && typeof live === 'object') return { ...live }
      } catch {}
    }
    if (this.selection && typeof this.selection === 'object') return { ...this.selection }
    try {
      const service = serviceOf(this.ctx, 'agentDefaultModel')
      const value = service?.currentSelection?.()
      if (value && typeof value === 'object') return value
    } catch {}
    return {}
  }

  #selectionParams() {
    const value = this.#selection()
    const provider = String(value?.provider || '').trim()
    const model = String(value?.model || '').trim()
    const effort = String(value?.reasoningEffort || '').trim()
    if (!provider || !model) return null
    return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
  }

  #applyModelSelection(agent) {
    const selection = this.#selectionParams()
    if (!selection || typeof agent?.model?.select !== 'function') return false
    try {
      agent.model.select(selection)
      return true
    } catch (error) {
      this.logger?.warn?.(`[ouk] ${this.sessionPrefix} model selection: ${error?.message || error}`)
      return false
    }
  }

  /**
   * Mount an agent preset into the scoped context. Without this the agent has
   * no tool composition and no base instructions — the same thing the Web GUI
   * does through its session controller before publishing an agent.
   */
  /**
   * Register the working folder as a Workspace and attach this session to it.
   * The GUI groups sessions by Workspace; a session nobody attached lands in
   * the "ungrouped" bucket, which hides its preset and system prompt. Retried
   * on every turn because the session header may not be readable yet at the
   * moment the agent is created.
   */
  async #attachWorkspace() {
    if (!this.grouped) return false
    if (this.workspaceId !== undefined) return true
    const registry = serviceOf(this.ctx, 'workspaceRegistry')
    if (!registry?.create || !this.cwd) {
      this.onWorkspaceError?.(`no registry: create=${typeof registry?.create} cwd=${this.cwd}`)
      return false
    }
    try {
      const ws = await registry.create(this.cwd, this.workspaceTitle || '大肥鱼')
      // `attachSession` lives on the Workspace entity, not on the registry.
      if (typeof ws?.attachSession === 'function') await ws.attachSession(this.sessionId)
      this.workspaceId = ws?.id
      this.workspaceError = ''
      try {
        const listed = (ws?.sessionIds || []).map(String).includes(String(this.sessionId))
        if (!listed) this.onWorkspaceError?.(`attach ok but not listed: ws=${ws?.path} cwd=${this.cwd} ids=${(ws?.sessionIds || []).length}`)
      } catch {}
      return true
    } catch (error) {
      this.workspaceError = String(error?.message || error)
      try { this.onWorkspaceError?.(this.workspaceError) } catch {}
      return false
    }
  }

  /** True once the session is listed under a Workspace (for status output). */
  get attached() {
    return this.workspaceId !== undefined
  }

  #presetValue() {
    const value = this.presetSource ? this.presetSource() : this.preset
    return String(value || '').trim()
  }

  #presetService() {
    try {
      const captured = this.presetRegistry?.()
      if (captured) return captured
    } catch {}
    return serviceOf(this.ctx, 'agentPresets')
  }

  async #mountPreset(agentCtx) {
    const presets = this.#presetService()
    if (!presets?.resolve || !presets?.mount) return undefined
    try {
      const resolved = await presets.resolve(this.#presetValue() || undefined)
      await presets.mount(agentCtx, resolved.id)
      return resolved.id
    } catch (error) {
      this.logger?.warn?.(`[ouk] ${this.sessionPrefix} preset mount failed: ${error?.message || error}`)
      return undefined
    }
  }

  #pinPermissions(agent, agentCtx = null) {
    const name = this.permissions
    try {
      const presets = serviceOf(this.ctx, 'permissionPresets')
      if (!presets?.set || !agent?.session) throw new Error('permissionPresets service unavailable')
      presets.set(agent.session, name)
      const actual = presets.current?.(agent.session)
      if (actual !== undefined && actual !== name) throw new Error(`session reports preset "${actual}"`)
    } catch (error) {
      const message = error?.message || String(error)
      this.logger?.warn?.(`[ouk] ${this.sessionPrefix} permissions: ${message}`)
      // Fail closed: a friend session that cannot be pinned to read-only must
      // not run with broader sandbox or approval rights.
      if (name !== 'danger-full-access') throw new Error(`无法把会话权限锁定为 ${name}：${message}`)
    }
    this.#applyApprovalPolicy(agent, agentCtx)
  }

  #applyApprovalPolicy(agent, agentCtx = null) {
    if (!this.approvalPolicy || !agent) return
    try {
      if (typeof agent.session?.append === 'function') {
        agent.session.append('approval/policy', { policy: this.approvalPolicy })
        return
      }
      const approval = serviceOf(agentCtx || this.ctx, 'approval') || serviceOf(this.ctx, 'approval')
      if (!approval?.setPolicy) throw new Error('approval service unavailable')
      approval.setPolicy(agent, this.approvalPolicy)
    } catch (error) {
      this.logger?.warn?.(`[ouk] ${this.sessionPrefix} approval: ${error?.message || error}`)
    }
  }

  /** Does this message start a new subject, unrelated to what we just talked about? */
  /**
   * Let the judgement model decide: does the new message continue this
   * conversation or start an unrelated one? Falls back to the lexical check
   * when no judge is wired or the call fails.
   */
  async #topicIsNew(topic) {
    const judge = this.topicJudge
    if (typeof judge === 'function') {
      try {
        const verdict = await judge(topic)
        if (typeof verdict === 'boolean') return verdict
      } catch {}
    }
    return this.#unrelatedTopic(topic)
  }

  #unrelatedTopic(topic) {
    const text = String(topic || '').trim()
    const body = text.replace(/^[\s\S]{0,400}?(?:消息|Message)[:：]\s*/u, '').replace(/\s+/g, '')
    if (body.length < 8) return false
    if (/(它|他|她|这个|那个|这样|那样|上面|刚才|继续|接着|还有|然后|对了|嗯|好|行|可以|谢谢|再|上面说的|你说的)/u.test(body.slice(0, 12))) return false
    const grams = (value) => {
      const out = new Set()
      for (let i = 0; i < value.length - 1; i += 1) out.add(value.slice(i, i + 2))
      return out
    }
    const mine = grams(body)
    if (!mine.size) return false
    for (const other of this.recentTopics) {
      const theirs = grams(other)
      if (!theirs.size) continue
      let hit = 0
      for (const gram of mine) if (theirs.has(gram)) hit += 1
      if (hit / Math.min(mine.size, theirs.size) >= 0.12) return false
    }
    return this.recentTopics.length > 0
  }

  #rememberTopic(topic) {
    const body = String(topic || '').replace(/\s+/g, '').slice(-400)
    if (body.length < 4) return
    this.recentTopics.push(body)
    while (this.recentTopics.length > 6) this.recentTopics.shift()
  }

  async ensure({ topic = '' } = {}) {
    const presetChoice = this.#presetValue()
    if (this.agent) {
      const fresh = this.systemKey ? String(this.systemKey()) : this.#systemText()
      // Edited prompt file, or a session that has answered too many times:
      // start a fresh agent instead of letting context pile up.
      if (this.turns >= this.sessionTurns || fresh !== this.systemTextSnapshot || presetChoice !== this.presetChoice) await this.dispose()
      else if (this.autoRotate && (await this.#topicIsNew(topic))) {
        this.logger?.info?.(`[ouk] ${this.sessionPrefix} 新话题与上文无关，换新会话`)
        await this.dispose()
      } else {
        this.#applyModelSelection(this.agent)
        return this.agent
      }
    }
    this.presetChoice = presetChoice
    const agents = serviceOf(this.ctx, 'agents')
    if (!agents?.create) throw new Error('DSH agents 服务不可用，无法创建聊天子智能体')

    const selection = this.#selectionParams() || {}
    const sessionId = `${this.sessionPrefix}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
    const agentOptions = {
      ...(selection.provider ? { provider: selection.provider } : {}),
      ...(selection.model ? { model: selection.model } : {}),
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      ...(this.maxTokens ? { maxTokens: this.maxTokens } : {}),
    }
    const systemText = this.#systemText()
    this.systemTextSnapshot = this.systemKey ? String(this.systemKey()) : systemText
    this.turns = 0
    if (this.resumeId) {
      const resumed = await this.#resume(this.resumeId, systemText)
      this.resumeId = null
      if (resumed) return this.agent
    }
    const meta = { cwd: this.cwd }
    const presets = this.#presetService()
    // Resolve up front so the session header records the mounted preset.
    if (presets?.resolve) {
      try {
        const resolved = await presets.resolve(this.#presetValue() || undefined)
        meta.agentPreset = resolved.id
      } catch (error) {
        this.logger?.warn?.(`[ouk] ${this.sessionPrefix} preset resolve failed: ${error?.message || error}`)
      }
    }
    const setup = async (agentCtx, agent) => {
      await this.#mountPreset(agentCtx)
      const systemPrompt = serviceOf(agentCtx, 'systemPrompt')
      if (systemText && systemPrompt?.section) {
        // One stable section: the rules and the session facts never change
        // between turns, so the request prefix (and its cache) stays intact.
        systemPrompt.section({ name: 'ouk:persona', order: 0, text: systemText })
      }
      this.#pinPermissions(agent, agentCtx)
      this.#applyModelSelection(agent)
      await this.setup?.(agentCtx, agent)
    }
    const handle = await agents.create({ sessionId, meta, agentOptions, setup })
    this.#bind(handle)
    this.logger?.info?.(`[ouk] ${this.sessionPrefix} agent ready: ${sessionId}`)
    return this.agent
  }

  /**
   * Mark that the model asked to end this turn. The `ouk_end_turn` tool uses
   * DSH's `concludeTurn()` marker so the turn closes as completed instead of
   * aborting its own tool call.
   */
  endTurn(reason = 'done') {
    this.turnEnded = true
    this.logger?.info?.(`[ouk] ${this.sessionPrefix} turn ended by model (${reason})`)
  }

  /** Continue the session this bridge used last time (unarchiving it first). */
  async #resume(sessionId, systemText) {
    const agents = serviceOf(this.ctx, 'agents')
    if (!agents?.resume) return false
    try {
      const registry = serviceOf(this.ctx, 'workspaceRegistry')
      if (registry?.unarchiveSession) {
        let archived = false
        try { archived = Boolean(registry.archivedSessionIds?.includes?.(sessionId)) } catch {}
        if (archived) {
          await registry.unarchiveSession(sessionId)
          this.logger?.info?.(`[ouk] ${this.sessionPrefix} 取消归档 ${sessionId} 后继续`)
        }
      }
      const selection = this.#selectionParams() || {}
      const agentOptions = {
        ...(selection.provider ? { provider: selection.provider } : {}),
        ...(selection.model ? { model: selection.model } : {}),
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
        ...(this.maxTokens ? { maxTokens: this.maxTokens } : {}),
      }
      const handle = await agents.resume({
        resumeSessionId: sessionId,
        agentOptions,
        setup: async (agentCtx, agent) => {
          await this.#mountPreset(agentCtx)
          const systemPrompt = serviceOf(agentCtx, 'systemPrompt')
          if (systemText && systemPrompt?.section) {
            systemPrompt.section({ name: 'ouk:persona', order: 0, text: systemText })
          }
          this.#pinPermissions(agent, agentCtx)
          this.#applyModelSelection(agent)
          await this.setup?.(agentCtx, agent)
        },
      })
      this.#bind(handle)
      this.turns = this.resumeTurns
      this.logger?.info?.(`[ouk] ${this.sessionPrefix} resumed: ${sessionId} (turns ${this.turns})`)
      try { this.onResume?.({ ok: true, id: sessionId, turns: this.turns }) } catch {}
      return true
    } catch (error) {
      this.logger?.warn?.(`[ouk] ${this.sessionPrefix} resume failed: ${error?.message || error}`)
      try { this.onResume?.({ ok: false, id: sessionId, error: String(error?.message || error) }) } catch {}
      return false
    }
  }

  /** Attach bookkeeping to a freshly created or resumed agent. */
  #bind(handle) {
    if (this.sessionId && activeBridges.get(this.sessionId) === this) activeBridges.delete(this.sessionId)
    this.handle = handle
    this.agent = handle.agent
    this.sessionId = handle.agent.id
    activeBridges.set(this.sessionId, this)
    this.#attachWorkspace().catch(() => {})
    try { this.onSession?.(this.sessionId) } catch {}
    this.unsubscribe = this.ctx.on('session/event', (session, event) => {
      if (!this.agent || session?.id !== this.sessionId) return
      if (event.type === 'tool/result') {
        const callId = String(event.data?.message?.toolCallId || event.data?.callId || '')
        const name = String(this.callNames?.get(callId) || event.data?.name || '?')
        const failed = Boolean(event.data?.message?.isError || event.data?.isError || event.data?.error)
        const streak = name === this.lastFailedTool ? (this.toolFailStreak || 0) + 1 : failed ? 1 : 0
        this.lastFailedTool = failed ? name : null
        this.toolFailStreak = streak
        if (streak >= Math.max(2, Number(this.breakerToolFailures) || 3)) {
          this.#trip(`tool-loop:${name}x${streak}`)
        }
        return
      }
      if (event.type === 'tool/call') {
        const name = event.data?.name || '?'
        if (event.data?.callId) {
          if (!this.callNames) this.callNames = new Map()
          this.callNames.set(String(event.data.callId), String(name))
          if (this.callNames.size > 50) this.callNames.delete(this.callNames.keys().next().value)
        }
        this.toolCalls.push({
          name,
          arguments: String(event.data?.arguments || '').slice(0, 500),
        })
        if (this.toolCalls.length > 20) this.toolCalls.shift()
        // Only the *mood* note closes a turn: a memory note can come before
        // the model has said anything, and cutting on it would swallow the
        // whole reply.
      } else if (event.type === 'assistant/message') {
        const text = textBlocks(event.data?.message)
        if (!text) return
        this.lastText = text
        this.#watchRepetition(text)
        // Speak it right now. The final reply path de-duplicates the case
        // where this turns out to be the last message of the turn, so nothing
        // is ever repeated and nothing waits for the turn to end.
        try {
          this.onMidText?.(text)
          this.midDelivered += 1
        } catch {}
      }
    })
  }

  /**
   * Degeneration guard: a model that starts looping (same paragraph again and
   * again, or one sentence repeated inside a single message) gets its turn cut
   * instead of flooding the chat.
   */
  #watchRepetition(text) {
    const norm = String(text || '').replace(/\s+/g, ' ').trim()
    if (!norm) return
    if (norm === this.lastTextNorm) {
      this.repeatStreak = (this.repeatStreak || 0) + 1
      if (this.repeatStreak >= 2) this.#trip('repeat')
    } else {
      this.repeatStreak = 0
    }
    this.lastTextNorm = norm
    const sentences = norm.split(/(?<=[。！？!?\n])/).map((x) => x.trim()).filter((x) => x.length >= 8)
    if (sentences.length >= 8) {
      const counts = new Map()
      let top = 0
      for (const line of sentences) {
        const n = (counts.get(line) || 0) + 1
        counts.set(line, n)
        if (n > top) top = n
      }
      if (top >= Math.max(6, Number(this.breakerRepeats) || 8)) this.#trip(`loop:${top}`)
    }
  }

  #trip(reason) {
    if (this.breakerReason) return
    this.breakerReason = reason
    this.cancelled = true
    this.logger?.warn?.(`[ouk] ${this.sessionPrefix} breaker tripped: ${reason}`)
    try { this.agent?.cancel?.({ kind: 'user' }) } catch {}
  }

  /**
   * Push new input into the turn that is running right now.
   *
   * `followup` always starts a *separate* turn; `steer` is the only way to
   * reach the current one (the driver claims it at its next step boundary).
   * Returns false when there is no running turn to steer, so callers can fall
   * back to queuing.
   */
  steer(prompt) {
    const agent = this.agent
    if (!agent || !this.busy || agent.status !== 'running') return false
    try {
      agent.steer(userMessage(prompt))
      return true
    } catch (error) {
      this.logger?.warn?.(`[ouk] ${this.sessionPrefix} steer failed: ${error?.message || error}`)
      return false
    }
  }

  async ask(prompt, { signal, timeoutMs, countTurn = true, topic = '' } = {}) {
    await this.ensure({ topic })
    this.#rememberTopic(topic)
    if (!this.attached) await this.#attachWorkspace()
    const agent = this.agent
    this.lastText = ''
    this.lastTextNorm = ''
    this.repeatStreak = 0
    this.toolFailStreak = 0
    this.lastFailedTool = null
    this.breakerReason = ''
    this.turnEnded = false
    this.toolCalls = []
    this.midDelivered = 0
    this.delivered = 0
    this.skipped = false
    let timer = null
    let onAbort = null
    const aborted = new Promise((_, reject) => {
      if (!signal) return
      if (signal.aborted) {
        reject(new Error('aborted'))
        return
      }
      onAbort = () => {
        try { agent.cancel?.({ kind: 'user' }) } catch {}
        reject(new Error('aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { agent.cancel?.({ kind: 'user' }) } catch {}
        this.cancelled = true
        reject(new Error('聊天子智能体超时'))
      }, Math.max(30_000, Number(timeoutMs) || this.timeoutMs))
    })
    try {
      this.busy = true
      // A cancelled turn may still be winding down; give it a moment so the
      // follow-up does not hit "agent is busy" and lose the nudge.
      if (this.cancelled) {
        this.cancelled = false
        await Promise.race([
          Promise.resolve(agent.whenIdle?.()).catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 20_000)),
        ])
      }
      agent.followup(userMessage(prompt))
      await Promise.race([agent.whenIdle(), timedOut, aborted])
    } finally {
      this.busy = false
      this.lastAskEndedAt = Date.now()
      if (timer) clearTimeout(timer)
      if (onAbort) signal?.removeEventListener('abort', onAbort)
      this.turns += countTurn ? 1 : 0
      try { this.onTurns?.(this.turns) } catch {}
    }
    return { text: this.lastText.trim(), tools: this.toolCalls.slice(), interrupted: Boolean(this.breakerReason), reason: this.breakerReason || '' }
  }

  async dispose() {
    try { this.unsubscribe?.() } catch {}
    this.unsubscribe = null
    const handle = this.handle
    const sessionId = this.sessionId
    this.handle = null
    this.agent = null
    this.sessionId = null
    if (sessionId && activeBridges.get(sessionId) === this) activeBridges.delete(sessionId)
    if (handle) {
      await handle.dispose().catch((error) => {
        this.logger?.warn?.(`[ouk] ${this.sessionPrefix} agent dispose: ${error?.message || error}`)
      })
    }
    // Rotating to a fresh session: the old one has done its job, put it in
    // the archive so the workspace list stays short. Service shutdown handles
    // its own batch elsewhere (the callback checks that flag).
    if (sessionId && this.onRotate) {
      try { await this.onRotate(sessionId) } catch (error) {
        this.logger?.warn?.(`[ouk] ${this.sessionPrefix} archive on rotate: ${error?.message || error}`)
      }
    }
  }
}
