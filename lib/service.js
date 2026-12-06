import fs, { readdirSync, renameSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryKeeper } from './memory.js'
import { LayeredMemory } from './memory2.js'
import { searchSessions } from './session-search.js'
import { sessionTitleText } from './title.js'
import { DeltaRpc } from './rpc.js'
import { resolveBinary } from './rpc-binary.js'
import { ChatStore } from './store.js'
import { DEFAULT_CONFIG } from './defaults.js'
import { ensurePromptsDir, savePersona } from './config-store.js'
export { DEFAULT_CONFIG } from './defaults.js'
import { AgentBridge, serviceOf } from './agent-bridge.js'
import { OwnerAgentBridge } from './owner.js'
import { PromptFiles } from './prompts.js'
import { EvolveBook, extractManaged, replaceManaged } from './evolve.js'
import { FRIEND_TOOLS, friendToolGuard } from './tool-policy.js'
import { ensureWorkspace, isInside, realRoot, safeAddress, safeFileName, uniquePath, workspaceFor } from './workspace.js'
import { detectLinkRequest, parseSyncCommand, parseUnlinkCommand, mergeMemoryText, wantsSyncInvite } from './identity.js'
import {
  composeSystemPrompt,
  TRANSLATE_RULES,
  COMPRESS_RULES,
  stripMarkdown,
  looksEnglish,
  timeoutPrompt,
  memoryBlock,
  MEMORY_RULES,
  fallbackMessages,
  evolveBlock,
  evolveReflectPrompt,
  formatTranscript,
  moodLine,
  TRANSCRIPT_LIMIT,
  friendPrompt,
  nowParts,
  ownerSystemPrompt,
  parseReply,
  splitReply,
  wantsSilence,
  proactivePrompt,
  wakePrompt,
  carePrompt,
} from './persona.js'

/**
 * Split the persona by markdown headings so each translation call is small
 * enough to finish; long sections are cut again at paragraph boundaries.
 */
export function splitForTranslation(source, limit = 2400) {
  const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n')
  const chunks = []
  let current = []
  const flush = () => {
    const text = current.join('\n').trim()
    if (text) chunks.push(text)
    current = []
  }
  for (const line of lines) {
    if (/^#{1,3} /.test(line) && current.some((item) => item.trim())) flush()
    current.push(line)
  }
  flush()
  const pieces = []
  for (const chunk of chunks) {
    if (chunk.length <= limit) {
      pieces.push(chunk)
      continue
    }
    let buffer = ''
    for (const paragraph of chunk.split(/\n{2,}/)) {
      if (buffer && buffer.length + paragraph.length + 2 > limit) {
        pieces.push(buffer.trim())
        buffer = ''
      }
      buffer = buffer ? `${buffer}\n\n${paragraph}` : paragraph
    }
    if (buffer.trim()) pieces.push(buffer.trim())
  }
  return pieces.length ? pieces : [String(source || '').trim()]
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = path.resolve(HERE, '..')

const CJK = /[\u3400-\u9fff]/

const VIEW_LABELS = {
  Image: 'image',
  Gif: 'GIF',
  Sticker: 'sticker',
  Video: 'video',
  Voice: 'voice message',
  Audio: 'audio file',
  File: 'file',
  Webxdc: 'mini app',
}


function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'))
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = () => {
      cleanup()
      reject(new Error('aborted'))
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}


function accountList(value) {
  if (Array.isArray(value)) return value
  if (value && Array.isArray(value.accounts)) return value.accounts
  return []
}

function transportList(value) {
  if (Array.isArray(value)) return value
  if (value && Array.isArray(value.transports)) return value.transports
  return []
}

function inviteAddress(invite) {
  try {
    const fragment = String(invite || '').split('#')[1] || ''
    const addr = new URLSearchParams(fragment).get('a')
    return addr ? decodeURIComponent(addr).trim().toLowerCase() : null
  } catch {
    return null
  }
}

function cleanError(error) {
  const text = String(error?.message || error || 'unknown')
  return text.replace(/\s+/g, ' ').slice(0, 600)
}

function ownerMessages(text) {
  const value = String(text || '').trim()
  if (!value) return []
  // Long command output is easier to read as one block; ordinary chat is
  // split into a couple of human-sized bubbles.
  if (value.length > 900 || value.includes('\n')) {
    return [value.slice(0, 4000)]
  }
  const parts = value
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length <= 1) return [value.slice(0, 2000)]
  const merged = []
  for (const part of parts) {
    if (merged.length && merged[merged.length - 1].length + part.length < 240) {
      merged[merged.length - 1] += `\n${part}`
    } else {
      merged.push(part)
    }
    if (merged.length >= 3) break
  }
  return merged.map((part) => part.slice(0, 2000))
}

/**
 * Background Delta Chat friend. Owns the RPC server, the account lifecycle,
 * the message loop, and the human-like reply timing.
 */
export class DeltaChatService {
  constructor(ctx, config = {}, logger) {
    this.ctx = ctx
    this.config = { ...DEFAULT_CONFIG, ...config }
    this.logger = logger
    this.store = new ChatStore(this.config.dataDir)
    // Style wording lives in prompts/persona.md; the structural rules stay
    // hardcoded and are concatenated with the file at agent creation.
    // Style prompt: `~/.dsh/delta-chat/prompts/persona.md` (seeded from the
    // copy shipped with the plugin); config.promptDir still overrides it.
    const promptDir = this.config.promptDir && String(this.config.promptDir).trim()
      ? String(this.config.promptDir).trim()
      : ensurePromptsDir(this.config)
    this.prompts = new PromptFiles({ dir: promptDir, logger })
    /** The character's own notebook of lessons (prompts/evolve.md). */
    this.evolve = new EvolveBook({
      dir: promptDir,
      capChars: Number(this.config.evolveChars) || 1200,
      logger,
    })
    /** Replies since the last self-reflection, and when it last ran. */
    this.evolveReplies = 0
    this.lastEvolveAt = 0
    /**
     * Inherited from the session that called `delta_chat_start`: cwd, agent
     * preset and model selection used by every chat agent (null = config
     * default).
     */
    this.session = null
    this.owner = this.#ownerBridge()
    /** Abnormal-exit retry bookkeeping (attempts, timer, fatal flag). */
    this.retry = { attempts: 0, timer: null, fatal: false }
    /** One chat agent per Delta Chat conversation; disposed with the service. */
    this.chatAgents = new Map()
    /** chatId -> LayeredMemory (weights/promotions), rebuilt lazily. */
    this.memCache = new Map()
    /** agent sessionId -> chatId, so an agent can speak before its turn ends. */
    this.sayTargets = new Map()
    /** sessionId -> bridge, so a tool call can end the turn that made it. */
    this.bridges = new Map()
    /** chatId -> [{ text, at }]: what was already said mid-turn, for de-duplication. */
    this.sayLog = new Map()
    this.sentFiles = new Set()
    this.inflightTexts = new Set()
    /** chatId -> recently sent bodies, used to never send the same text twice. */
    this.sentBodies = new Map()
    /** chatId -> ms of the last outgoing message, so an unanswered steer is known. */
    this.lastSentAt = new Map()
    /** Chat of the owner request currently running (owner agents are shared). */
    this.ownerChatId = null
    /**
     * Long-term memory: older messages get folded into `chat.longMemory`, so
     * prompts stay short no matter how long a chat has been going.
     */
    this.memory = new MemoryKeeper({
      ask: (prompt) => this.#memoryAsk(prompt),
      logger,
      cap: Number(this.config.memoryChars) || 3000,
      keep: Number(this.config.transcriptLimit) || TRANSCRIPT_LIMIT,
    })
    this.memoryAgent = null
    this.judge = null
    this.rpc = null
    this.running = false
    this.starting = null
    this.abort = null
    this.pollTask = null
    this.proactiveTimer = null
    this.pending = new Map()
    /** chatId -> { startedAt, lastInterjectAt }: busy-with-a-reply windows. */
    this.thinking = new Map()
    this.pairAttempts = new Map()
    /** code -> { from, to, fromChatId, toChatId, at }: pending identity links. */
    this.pendingLinks = new Map()
    /** One-time sync invites: code -> { from, fromChatId, at }. */
    this.syncInvites = new Map()
    /** Chat of the most recent owner request, used by the send-file tool. */
    this.lastOwnerChatId = null
    /** Chat whose agent is running right now, used by delta_chat_schedule. */
    this.lastActiveChatId = null
    this.lastActiveIsOwner = false
    this.scheduleTimer = null
    this.seenTimer = null
    this.lastSeenPingAt = 0
    this.careTimer = null
    this.transportAddrs = new Set()
    this.work = Promise.resolve()
    this.startedAt = null
    this.lastPollAt = null
    this.account = null
    try { this.store.load() } catch (error) {
      logger?.warn?.(`[delta-chat] 读取本地状态失败：${cleanError(error)}`)
    }
  }

  async start(options = {}) {
    this.stopping = false
    if (options?.session) this.session = options.session
    if (this.retry.timer) {
      clearTimeout(this.retry.timer)
      this.retry.timer = null
    }
    this.retry.fatal = false
    if (this.running) return this.status()
    if (this.starting) return this.starting
    this.starting = this.#start().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  async #start() {
    this.store.load()
    this.store.state.lastError = null
    this.memCache.clear()
    this.chatAgents.clear()
    try { this.#seedMemory() } catch (error) { this.logger?.warn?.(`[delta-chat] memory seed: ${cleanError(error)}`) }
    this.owner = this.#ownerBridge()
    // The bound owner lives only in state.json (and is set by the settings
    // page, /pair, or delta_chat_owner). Config files are never a second source.
    if (!this.store.state.ownerAddr && !this.store.state.pairCode) {
      this.store.state.pairCode = String(Math.floor(100000 + Math.random() * 900000))
    }
    this.store.save()
    const resolved = resolveBinary(this.config, { packageRoot: PACKAGE_ROOT })
    this.binaryInfo = resolved
    this.store.audit('rpc.binary', { path: resolved.path, source: resolved.source, target: `${process.platform}-${process.arch}` })
    this.rpc = new DeltaRpc(resolved.path, this.store.rpcDir)
    this.rpc.on('stderr', (line) => this.logger?.debug?.(`[delta-chat] rpc: ${line}`))
    this.rpc.on('exit', ({ code, signal }) => {
      if (!this.running) return
      const reason = `Delta Chat 内核退出（code=${code}, signal=${signal}）`
      this.running = false
      this.#setError(reason)
      this.#clearTimers()
      this.#onAbnormalClose(reason)
    })
    try {
      await this.rpc.start()
      const account = await this.#ensureAccount()
      this.account = account
      await this.rpc.call('start_io_for_all_accounts', [], { timeoutMs: 30_000 })
      this.running = true
      await this.#migrateWorkspaces().catch(() => {})
      this.startedAt = Date.now()
      this.abort = new AbortController()
      this.store.state.lastStartedAt = this.startedAt
      this.store.state.lastStoppedAt = null
      // Remembered so the next DSH boot can bring the bot back up.
      this.store.state.desiredRunning = true
      this.store.state.inheritedSession = this.session || null
      this.retry.attempts = 0
      this.store.save()
      this.store.audit('service.start', { accountId: account.id, addr: account.addr })
      // Bring the last sessions back up right away (unarchiving when needed),
      // so a restart visibly continues where the previous run stopped.
      setTimeout(() => { this.#prewarmSessions().catch(() => {}) }, 1500)
      setTimeout(() => { this.#archiveStaleUtility().catch(() => {}) }, 4000)
      this.translatePersona()
        .catch((error) => this.logger?.warn?.(`[delta-chat] prompt translate failed: ${cleanError(error)}`))
        .finally(() => { this.localizeState().catch(() => {}) })
      this.pollTask = this.#pollLoop().catch((error) => {
        if (this.running) this.#setError(`消息循环停止：${cleanError(error)}`)
      })
      const interval = Math.max(15_000, Math.min(60_000, Number(this.config.proactiveTickMs) || 45_000))
      this.proactiveTimer = setInterval(() => {
        this.#tickProactive().catch((error) => this.logger?.warn?.(`[delta-chat] proactive: ${cleanError(error)}`))
      }, interval)
      this.scheduleTimer = setInterval(() => {
        this.#tickSchedules().catch((error) => this.logger?.warn?.(`[delta-chat] scheduled: ${cleanError(error)}`))
      }, 15_000)
      // Every "seenPingSeconds" the bot sends an empty reaction to each friend's
      // last message: invisible in the UI, but the core refreshes last_seen.
      this.lastSeenPingAt = Date.now()
      this.seenTimer = setInterval(() => {
        this.#tickSeen().catch((error) => this.logger?.warn?.(`[delta-chat] seen: ${cleanError(error)}`))
      }, 15_000)
      return this.status()
    } catch (error) {
      this.running = false
      await this.rpc.stop().catch(() => {})
      this.rpc = null
      this.#setError(`启动失败：${cleanError(error)}`)
      throw error
    }
  }

  /**
   * Apply a new effective configuration (settings page). Rebuilds the prompt
   * reader and the owner bridge, then restarts a running service so numbers
   * like memory size / poll interval take effect immediately.
   */
  async applyConfig(rawConfig = {}) {
    const prevRunning = this.running
    this.config = { ...DEFAULT_CONFIG, ...(rawConfig || {}) }
    const promptDir = this.config.promptDir && String(this.config.promptDir).trim()
      ? String(this.config.promptDir).trim()
      : ensurePromptsDir(this.config)
    this.prompts = new PromptFiles({ dir: promptDir, logger: this.logger })
    // Owner changes do not travel through config: the settings API calls
    // setOwner() so state.json stays the single source of truth.
    this.owner = this.#ownerBridge()
    this.translatePersona().catch(() => {})
    if (prevRunning) {
      await this.stop({ explicit: false }).catch(() => {})
      await this.start({ session: this.session }).catch((error) => {
        this.logger?.warn?.(`[delta-chat] reconfigure start failed: ${cleanError(error)}`)
      })
    }
    return this.status()
  }

  /**
   * Called once when the plugin loads: if the service was running when DSH
   * shut down, start it again and keep retrying an abnormal exit.
   */
  async resume() {
    if (this.running || this.starting) return this.status()
    this.store.load()
    const wanted = this.store.state.desiredRunning
    if (!wanted || !this.config.autoResume) return this.status()
    if (this.store.state.inheritedSession) this.session = this.store.state.inheritedSession
    this.store.audit('service.resume', { attempts: 0 })
    this.retry.attempts = 0
    this.#retrySoon(0)
    return this.status()
  }

  #retrySoon(delayMs) {
    if (this.retry.timer) clearTimeout(this.retry.timer)
    this.retry.timer = setTimeout(() => {
      this.retry.timer = null
      this.#retryNow().catch((error) => this.logger?.warn?.(`[delta-chat] retry: ${cleanError(error)}`))
    }, Math.max(0, delayMs))
  }

  async #retryNow() {
    if (this.running || this.starting) return
    this.retry.attempts += 1
    const attempt = this.retry.attempts
    const max = Math.max(1, Number(this.config.retryMax) || 8)
    this.store.audit('service.retry', { attempt, max })
    try {
      await this.start()
      this.store.audit('service.retry_ok', { attempt })
      this.store.state.lastError = null
      this.store.save()
      return
    } catch (error) {
      this.store.audit('service.retry_fail', { attempt, error: cleanError(error) })
      if (attempt >= max) {
        await this.#reportFatal(error).catch(() => {})
        return
      }
      const every = Math.max(1, Number(this.config.retryEveryMinutes) || 30) * 60_000
      this.#retrySoon(every)
    }
  }

  /** Crash hook: an unexpected kernel exit keeps the "should be running" flag. */
  #onAbnormalClose(reason) {
    if (!this.config.autoResume) return
    if (this.retry.timer) return
    this.store.audit('service.abnormal', { reason })
    this.store.state.desiredRunning = true
    this.store.save()
    this.retry.attempts = 0
    this.#retrySoon(0)
  }

  /**
   * Give up after the last retry: best-effort, send the shutdown log to every
   * friend over Delta Chat. If the kernel cannot come up at all, this is the
   * end of the line and the failure only lands in the audit log.
   */
  async #reportFatal(error) {
    if (this.retry.fatal) return
    this.retry.fatal = true
    const log = this.#crashLog(error)
    this.store.audit('service.fatal', { error: cleanError(error), log: log.slice(0, 2000) })
    this.store.state.lastFatalAt = Date.now()
    this.store.save()
    let rpc = this.rpc
    let spawned = false
    try {
      if (!rpc) {
        const resolved = resolveBinary(this.config, { packageRoot: PACKAGE_ROOT })
        rpc = new DeltaRpc(resolved.path, this.store.rpcDir)
        await rpc.start()
        await rpc.call('start_io_for_all_accounts', [], { timeoutMs: 30_000 })
        spawned = true
      }
      const accountId = this.store.state.accountId
      const chats = Object.values(this.store.state.chats || {}).filter((chat) => !chat.isGroup && chat.addr)
      let sent = 0
      for (const chat of chats) {
        try {
          await rpc.call('send_msg', [accountId, chat.chatId, { text: log }], { timeoutMs: 30_000 })
          sent += 1
        } catch {}
      }
      this.store.audit('service.fatal_report', { sent, chats: chats.length })
    } catch (reportError) {
      this.store.audit('service.fatal_report_failed', { error: cleanError(reportError) })
    } finally {
      if (spawned && rpc) await rpc.stop().catch(() => {})
    }
    this.store.save()
  }

  #crashLog(error) {
    const lines = [
      '大肥鱼异常关闭了。',
      `时间：${new Date().toISOString()}`,
      `连续重试失败：${this.retry.attempts} 次`,
      `最后一次错误：${cleanError(error) || this.store.state.lastError || '未知'}`,
      '',
      '最近的日志：',
    ]
    try {
      const audit = fs.readFileSync(this.store.auditFile, 'utf8').trim().split('\n').slice(-15)
      for (const line of audit) lines.push(line.slice(0, 400))
    } catch (readError) {
      lines.push(`（读取日志失败：${cleanError(readError)}）`)
    }
    return lines.join('\n')
  }

  /** Current transports of this account: [{addr, host, current}]. */
  async relayList() {
    const id = Number(this.store.state.accountId)
    if (!id) return []
    let list = []
    try { list = transportList(await this.rpc.call('list_transports', [id], { timeoutMs: 20_000 })) } catch { return [] }
    const current = String(this.store.state.addr || '').toLowerCase()
    return list
      .map((item) => {
        const addr = String(item?.addr || '').trim()
        const host = addr.includes('@') ? addr.split('@').pop() : ''
        return { addr, host, current: addr.toLowerCase() === current }
      })
      .filter((item) => item.addr)
  }

  /** "nine.testrun.org" / "https://nine.testrun.org" / "DCACCOUNT:..." -> DCACCOUNT QR payload. */
  #relayQr(target) {
    const raw = String(target || '').trim().replace(/^dcaccount:/i, '')
    if (!raw) throw new Error('要给出中转站地址，比如 nine.testrun.org')
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
    let url
    try { url = new URL(withScheme) } catch { throw new Error(`看不懂这个中转站地址：${target}`) }
    if (!url.hostname || url.hostname.includes(' ')) throw new Error(`看不懂这个中转站地址：${target}`)
    // Delta Chat appends "/new" itself; a trailing slash makes it POST to "/",
    // which chatmail relays answer with "405 Not Allowed".
    const base = `${url.origin}${url.pathname.replace(/\/+$/, '')}`
    return { host: url.hostname, qr: `DCACCOUNT:${base}` }
  }

  /** Add one more relay as a transport; the account keeps its existing address. */
  async addRelay(target, { via = 'tool' } = {}) {
    const { host, qr } = this.#relayQr(target)
    const id = Number(this.store.state.accountId)
    if (!id) throw new Error('服务还没启动，账号还没就绪')
    const before = await this.relayList()
    if (before.some((item) => item.host.toLowerCase() === host.toLowerCase())) {
      const existing = before.find((item) => item.host.toLowerCase() === host.toLowerCase())
      throw new Error(`已经在 ${host} 上有地址了：${existing.addr}`)
    }
    this.store.audit('relay.add_start', { host, via, qr })
    let result = null
    try {
      result = await this.rpc.call('add_transport_from_qr', [id, qr], { timeoutMs: 240_000 })
    } catch (error) {
      this.store.audit('relay.add_failed', { host, error: cleanError(error) })
      throw new Error(`在 ${host} 申请地址失败：${cleanError(error)}（可能是网络不通或这个中转站不接受新账号）`)
    }
    const after = await this.relayList()
    const added = after.find((item) => item.host.toLowerCase() === host.toLowerCase())
    this.transportAddrs = new Set(after.map((item) => item.addr.toLowerCase()))
    // New address does not replace the invite address automatically;
    // use /relay set <地址> when you want new friends invited there.
    if (added?.addr && !this.store.state.addr) {
      this.store.state.addr = added.addr
      try {
        const invite = await this.rpc.call('get_chat_securejoin_qr_code', [id, null], { timeoutMs: 30_000 })
        if (invite) this.store.state.invite = invite
      } catch {}
      this.store.save()
    }
    this.store.audit('relay.added', { host, addr: added?.addr || null, via })
    return { host, addr: added?.addr || null, transports: after, raw: result }
  }

  /**
   * Attach a mailbox that already exists as one more transport.
   * Works for relays that do not offer programmatic account creation.
   */
  async addRelayLogin(addr, password, { via = 'tool' } = {}) {
    const email = String(addr || '').trim()
    const secret = String(password || '')
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(`地址不对：${addr}`)
    if (!secret) throw new Error('要给邮箱密码')
    const id = Number(this.store.state.accountId)
    if (!id) throw new Error('服务还没启动，账号还没就绪')
    const list = await this.relayList()
    if (list.some((item) => item.addr.toLowerCase() === email.toLowerCase())) {
      throw new Error(`已经挂过这个地址了：${email}`)
    }
    this.store.audit('relay.login_start', { addr: email, via })
    try {
      // The kernel takes one struct argument: [accountId, {addr, password}].
      await this.rpc.call('add_or_update_transport', [id, { addr: email, password: secret }], { timeoutMs: 240_000 })
    } catch (error) {
      this.store.audit('relay.login_failed', { addr: email, error: cleanError(error) })
      throw new Error(`挂载 ${email} 失败：${cleanError(error)}`)
    }
    const after = await this.relayList()
    this.transportAddrs = new Set(after.map((item) => item.addr.toLowerCase()))
    this.store.state.addr = email
    try {
      const invite = await this.rpc.call('get_chat_securejoin_qr_code', [id, null], { timeoutMs: 30_000 })
      if (invite) this.store.state.invite = invite
    } catch {}
    this.store.save()
    this.store.audit('relay.login_ok', { addr: email, via })
    return { addr: email, transports: after }
  }

  /** Remove one transport by address or relay host; the last one is kept. */
  async setRelayAddress(target, { via = 'tool' } = {}) {
    const want = String(target || '').trim().toLowerCase()
    const list = await this.relayList()
    const hit = list.find((item) => item.addr.toLowerCase() === want)
    if (!hit) throw new Error(`没有这个地址：${target}（现有：${list.map((i) => i.addr).join('、')}）`)
    this.store.state.addr = hit.addr
    const id = Number(this.store.state.accountId)
    try {
      const invite = await this.rpc.call('get_chat_securejoin_qr_code', [id, null], { timeoutMs: 30_000 })
      if (invite) this.store.state.invite = invite
    } catch {}
    this.store.save()
    this.store.audit('relay.set_default', { addr: hit.addr, via })
    return hit.addr
  }
  async removeRelay(target, { via = 'tool' } = {}) {
    const list = await this.relayList()
    if (list.length <= 1) throw new Error('只剩一个中转站了，删掉它大肥鱼就联系不上了')
    const needle = String(target || '').trim().toLowerCase()
    if (!needle) throw new Error('要说明删哪个：地址或中转站域名')
    const hit = list.find((item) => item.addr.toLowerCase() === needle)
      || list.find((item) => item.host.toLowerCase() === needle)
      || list.find((item) => item.addr.toLowerCase().startsWith(needle))
    if (!hit) throw new Error(`没有这个中转站：${target}`)
    const id = Number(this.store.state.accountId)
    try {
      await this.rpc.call('delete_transport', [id, hit.addr], { timeoutMs: 60_000 })
    } catch (error) {
      this.store.audit('relay.remove_failed', { addr: hit.addr, error: cleanError(error) })
      throw new Error(`删除 ${hit.addr} 失败：${cleanError(error)}`)
    }
    this.store.audit('relay.removed', { addr: hit.addr, via })
    const left = await this.relayList()
    this.transportAddrs = new Set(left.map((item) => item.addr.toLowerCase()))
    if (String(this.store.state.addr || '').toLowerCase() === hit.addr.toLowerCase()) {
      const next = left.find((item) => item.current) || left[0]
      if (next) this.store.state.addr = next.addr
      this.store.save()
    }
    return { removed: hit.addr, transports: left }
  }

  async #ensureAccount() {
    const accounts = accountList(await this.rpc.call('get_all_accounts', [], { timeoutMs: 20_000 }))
    let id
    if (accounts.length) {
      id = Number(accounts[0].id)
    } else {
      id = Number(await this.rpc.call('add_account', [], { timeoutMs: 20_000 }))
      this.store.audit('account.created', { accountId: id })
    }
    if (!Number.isInteger(id) || id <= 0) throw new Error('Delta Chat 没有返回有效的账号 id')

    let info = null
    try { info = await this.rpc.call('get_account_info', [id], { timeoutMs: 20_000 }) } catch {}
    let transports = []
    try { transports = transportList(await this.rpc.call('list_transports', [id], { timeoutMs: 20_000 })) } catch {}
    // Only bootstrap on a truly fresh profile. `init_transports` is documented
    // to "add further ones in the background", and older versions kept adding
    // a relay on every restart which silently changed the profile address.
    const needsTransport = transports.length === 0 && (!info || info.kind !== 'Configured')
    if (needsTransport) {
      this.logger?.info?.('[delta-chat] creating chatmail transport (this can take a minute)')
      try {
        await this.rpc.call('init_transports', [id, null], { timeoutMs: 240_000 })
      } catch (error) {
        throw new Error(
          `自动创建 chatmail 账号失败：${cleanError(error)}。` +
            '这通常是当前网络无法连上 chatmail 中转站；请换网络后重试，或把已有账号的数据目录放到 dataDir/rpc。',
        )
      }
      try { transports = transportList(await this.rpc.call('list_transports', [id], { timeoutMs: 20_000 })) } catch {}
    }
    this.transportAddrs = new Set(
      transports
        .map((transport) => String(transport?.addr || '').trim().toLowerCase())
        .filter(Boolean),
    )

    await this.rpc.call(
      'batch_set_config',
      [id, { displayname: this.config.displayName || '大肥鱼', selfstatus: this.config.selfStatus || '' }],
      { timeoutMs: 20_000 },
    )

    // A picture dropped next to the data (avatar.png) becomes the account's
    // avatar on every start; nothing else is required from the user.
    const avatarPath = path.join(this.store.dataDir, this.config.avatarFile || 'avatar.png')
    if (fs.existsSync(avatarPath)) {
      try {
        await this.rpc.call('set_config', [id, 'selfavatar', avatarPath], { timeoutMs: 60_000 })
        this.store.audit('avatar.set', { path: avatarPath })
      } catch (error) {
        this.store.audit('avatar.failed', { path: avatarPath, error: cleanError(error) })
        this.logger?.warn?.(`[delta-chat] 设置头像失败：${cleanError(error)}`)
      }
    }

    // The securejoin QR is the authoritative source for which transport is
    // active: an account can keep older transports, and list_transports()
    // order is not a reliable indicator.
    let invite = null
    try {
      invite = await this.rpc.call('get_chat_securejoin_qr_code', [id, null], { timeoutMs: 30_000 })
    } catch (error) {
      this.logger?.warn?.(`[delta-chat] 生成邀请链接失败：${cleanError(error)}`)
    }

    let addr = inviteAddress(invite)
    if (!addr) {
      let configured = null
      try { configured = await this.rpc.call('get_config', [id, 'addr'], { timeoutMs: 15_000 }) } catch {}
      if (configured && typeof configured === 'string') addr = configured
    }
    if (!addr) addr = transports.at(-1)?.addr || null
    try { info = await this.rpc.call('get_account_info', [id], { timeoutMs: 20_000 }) } catch {}
    if (!addr && info?.addr) addr = info.addr
    if (!addr) throw new Error('Delta Chat 账号已创建，但读不到邮箱地址（transport 未就绪）')
    if (transports.length > 1) {
      this.logger?.warn?.(`[delta-chat] 账号有 ${transports.length} 个 transport，使用当前邀请地址 ${addr}`)
    }

    this.store.state.accountId = id
    this.store.state.addr = addr
    this.store.state.displayName = this.config.displayName || '大肥鱼'
    this.store.state.invite = invite || this.store.state.invite || null
    this.store.save()
    this.store.audit('account.ready', { accountId: id, addr, invite: Boolean(invite) })
    try { this.relayCache = await this.relayList() } catch { this.relayCache = [] }
    return { id, addr, invite, info }
  }

  async #pollLoop() {
    const signal = this.abort?.signal
    while (this.running) {
      let ids = []
      try {
        ids = await this.rpc.call('get_next_msgs', [this.store.state.accountId], { timeoutMs: 120_000 })
        this.lastPollAt = Date.now()
      } catch (error) {
        if (!this.running || signal?.aborted) break
        const message = cleanError(error)
        if (/timeout/i.test(message)) continue
        this.#setError(`拉取消息失败：${message}`)
        await sleep(4000, signal).catch(() => {})
        continue
      }
      if (Array.isArray(ids)) {
        for (const id of ids) {
          if (!this.running) break
          try {
            await this.#handleIncoming(Number(id))
          } catch (error) {
            this.#setError(`处理消息 #${id} 失败：${cleanError(error)}`)
            this.store.audit('message.error', { messageId: Number(id), error: cleanError(error) })
          }
        }
      }
      await sleep(Math.max(800, Number(this.config.pollIntervalMs) || 2500), signal).catch(() => {})
    }
  }

  async #handleIncoming(messageId) {
    if (!Number.isFinite(messageId) || messageId <= 0) return
    if (this.store.seen(messageId)) return
    const messages = await this.rpc.call('get_messages', [this.store.state.accountId, [messageId]], { timeoutMs: 20_000 })
    const message = Array.isArray(messages) ? messages[0] : messages?.[messageId] ?? messages?.[String(messageId)]
    if (!message) return
    if (message.isInfo) {
      this.store.markSeen(messageId)
      this.store.save()
      return
    }
    // fromId is a contact id, not an account id: a friend's contact id can
    // legitimately equal the account id or the self-contact id (1). Only the
    // sender address reliably identifies our own outgoing messages. A profile
    // may have several transports, so check every known transport address.
    const senderAddr = String(message.sender?.address || '').trim().toLowerCase()
    if (senderAddr && (senderAddr === String(this.store.state.addr || '').toLowerCase() || this.transportAddrs.has(senderAddr))) {
      this.store.markSeen(messageId)
      return
    }

    const chatId = Number(message.chatId)
    let fullChat = null
    try {
      fullChat = await this.rpc.call('get_full_chat_by_id', [this.store.state.accountId, chatId], { timeoutMs: 15_000 })
    } catch {}
    if (fullChat?.isDeviceChat || fullChat?.isSelfTalk) {
      this.store.markSeen(messageId)
      return
    }
    if (fullChat?.isContactRequest) {
      try {
        await this.rpc.call('accept_chat', [this.store.state.accountId, chatId], { timeoutMs: 20_000 })
        fullChat = await this.rpc.call('get_full_chat_by_id', [this.store.state.accountId, chatId], { timeoutMs: 15_000 })
        this.store.audit('chat.accepted', { chatId })
      } catch (error) {
        this.store.audit('chat.accept_failed', { chatId, error: cleanError(error) })
      }
    }

    const ageHours = (Date.now() / 1000 - Number(message.timestamp || 0)) / 3600
    const isGroup = fullChat?.chatType === 'Group' || (Array.isArray(fullChat?.contactIds) && fullChat.contactIds.length > 1)
    const sender = String(message.sender?.address || '').trim().toLowerCase()
    const isOwner = Boolean(!isGroup && this.#isOwnerChat(chatId, sender))
    let text = await this.#describeMessage(message)
    const received = await this.#receiveAttachment(messageId, message, chatId, isGroup ? '' : sender)
    if (received) text = `${text} (attachment saved to ${received.abs})`
    if (!text) {
      this.store.markSeen(messageId)
      return
    }
    if (isGroup && !this.#addressedToMe(text, message)) {
      this.store.markSeen(messageId)
      return
    }

    const chat = this.store.chat(chatId)
    chat.name = fullChat?.name || message.sender?.displayName || message.sender?.address || chat.name || `#${chatId}`
    this.#notePeerAddress(chatId, chat, message.sender?.address)
    chat.isGroup = Boolean(isGroup)
    if (!isGroup) {
      const fp = await this.#peerFingerprint(chatId, chat.addr, fullChat?.contactIds)
      if (fp) this.#noteFingerprint(chatId, chat, fp)
    }
    if (!isGroup && this.#isOwnerChat(chatId, chat.addr, chat.fingerprint)) {
      chat.owner = true
      if (chat.fingerprint) {
        this.store.state.ownerFingerprints = [...new Set([...(this.store.state.ownerFingerprints || []), chat.fingerprint])]
      }
      const ids = new Set((this.store.state.ownerChatIds || []).map(Number))
      if (!ids.has(Number(chatId))) {
        ids.add(Number(chatId))
        this.store.state.ownerChatIds = [...ids]
        this.store.audit('peer.owner_chat', { chatId, addr: chat.addr })
      }
    }
    // Commands are instructions to the plugin, not things said to the
    // character: keep them out of the transcript so they never take up the
    // 16-message window or get "remembered" as conversation.
    const commandLike = /^[/／]/.test(String(text || '').trim())
    if (!commandLike) {
      this.store.appendHistory(chatId, {
        id: messageId,
        role: 'friend',
        name: chat.name,
        text,
        ts: Number(message.timestamp) || Math.floor(Date.now() / 1000),
      })
    }
    this.store.markSeen(messageId)
    await this.#markSeenRemote(messageId)
    this.store.state.stats.incoming += 1
    this.store.save()
    this.store.audit('message.in', { chatId, messageId, name: chat.name, text: text.slice(0, 300), ageHours: Math.round(ageHours) })

    if (ageHours > (Number(this.config.maxBacklogHours) || 72)) {
      this.store.audit('message.backlog_skip', { chatId, messageId, ageHours: Math.round(ageHours) })
      return
    }

    // Everything the plugin itself answers while handling a command is
    // plumbing: `ephemeralReply` keeps it out of the transcript as well.
    this.ephemeralReply = true
    try {
    if (!isGroup && await this.#maybePair(chatId, sender, text)) return
    if (isOwner && await this.#maybeOwnerControl(chatId, text)) return
    if (!isGroup && await this.#maybeLink(chatId, sender, isOwner, text)) return

    // A leading slash means "I am trying to use a command". Anything that did
    // not match above is a command we do not know: answer with /help instead
    // of handing the raw text to the model (which has no command table).
    const typed = String(text || '').trim()
    if (/^[/／]/.test(typed)) {
      if (/^[/／](?:status|状态)$/i.test(typed)) {
        this.store.audit('command.status', { chatId })
        await this.#sendSimple(chatId, this.statusText().slice(0, 3500))
        return
      }
      if (/^[/／](?:friends|好友|好友列表|contacts|list)$/i.test(typed)) {
        this.store.audit('command.friends', { chatId, sender })
        await this.#sendSimple(chatId, this.#friendsText().slice(0, 3500))
        return
      }
      const promptsMatch = /^[/／](?:prompts|提示词)\s*(.*)$/i.exec(typed)
      if (promptsMatch) {
        this.store.audit('command.prompts', { chatId, sender, arg: promptsMatch[1].slice(0, 120) })
        await this.#handlePromptsCommand(chatId, sender, isOwner, promptsMatch[1])
        return
      }
      const moveMatch = /^[/／](?:move|迁移)\s*(.*)$/i.exec(typed)
      if (moveMatch) {
        this.store.audit('command.move', { chatId, sender, arg: moveMatch[1].slice(0, 140) })
        await this.#handleMoveCommand(chatId, sender, isOwner, moveMatch[1])
        return
      }
      const relayMatch = /^[/／](?:relay|中转|中转站|服务器)\s*(.*)$/i.exec(typed)
      if (relayMatch) {
        this.store.audit('command.relay', { chatId, sender, arg: relayMatch[1].slice(0, 120) })
        await this.#handleRelayCommand(chatId, sender, isOwner, relayMatch[1])
        return
      }
      const removeMatch = /^[/／](?:delete|删除)\s*(.*)$/i.exec(typed)
      if (removeMatch) {
        this.store.audit('command.delete', { chatId, sender, arg: removeMatch[1].slice(0, 120) })
        await this.#handleDeleteCommand(chatId, sender, isOwner, removeMatch[1])
        return
      }
      const known = /^[/／](?:help|帮助|命令|\?|？)$/i.test(typed)
      this.store.audit(known ? 'command.help' : 'command.redirect', { chatId, text: typed.slice(0, 80) })
      await this.#sendSimple(chatId, this.#helpText())
      return
    }

    } finally {
      this.ephemeralReply = false
    }

    const item = { id: messageId, text, ts: Number(message.timestamp) || Math.floor(Date.now() / 1000) }
    if (isOwner) {
      this.#queueOwner(chatId, item)
    } else {
      this.#queueReply(chatId, item)
    }
  }

  async #maybePair(chatId, sender, text) {
    const match = /^\/(?:pair|绑定)\s+(\d{6})$/i.exec(String(text || '').trim())
    if (!match) return false
    if (this.store.state.ownerAddr) {
      await this.#sendSimple(chatId, '已经有主人了，别乱绑。')
      return true
    }
    const code = String(this.store.state.pairCode || '')
    const now = Date.now()
    let attempt = this.pairAttempts.get(sender)
    if (attempt?.lockedUntil && attempt.lockedUntil > now) {
      this.store.audit('owner.pair_locked', { sender })
      return true
    }
    if (attempt?.lockedUntil && attempt.lockedUntil <= now) {
      attempt = null
      this.pairAttempts.delete(sender)
    }
    if (!code || match[1] !== code) {
      if (!attempt) attempt = { count: 0, firstAt: now, lockedUntil: 0 }
      attempt.count += 1
      if (attempt.count >= 5) attempt.lockedUntil = now + 10 * 60_000
      this.pairAttempts.set(sender, attempt)
      this.store.audit('owner.pair_failed', { sender, attempts: attempt.count, locked: Boolean(attempt.lockedUntil) })
      if (attempt.lockedUntil) await this.#sendSimple(chatId, '试太多次了，过十分钟再试。')
      else if (attempt.count <= 3) await this.#sendSimple(chatId, '绑定码不对，再看一眼。')
      return true
    }
    this.pairAttempts.delete(sender)
    this.store.state.ownerAddr = sender
    this.store.state.ownerBoundAt = now
    this.store.state.pairCode = null
    this.store.save()
    this.store.audit('owner.bound', { addr: sender })
    await this.#sendSimple(chatId, '绑上了。以后你说话我干活，别人说话我陪聊。')
    return true
  }

  async #maybeOwnerControl(chatId, text) {
    if (!/^\/(?:unpair|解绑)\s*$/i.test(String(text || '').trim())) return false
    this.store.state.ownerAddr = null
    this.store.state.ownerBoundAt = null
    this.store.state.pairCode = String(Math.floor(100000 + Math.random() * 900000))
    this.store.save()
    this.store.audit('owner.unbound', { chatId })
    await this.owner.dispose()
    await this.#sendSimple(chatId, '行，我先变回普通网友。')
    return true
  }

  // Delta Chat only emits a read receipt for messages the core itself marks as
  // seen; the local store's markSeen() is a private bookkeeping flag. Call this
  // whenever a message has actually been read so the other side sees the ticks.
  async #markSeenRemote(messageId) {
    try {
      await this.rpc.call('markseen_msgs', [this.store.state.accountId, [messageId]], { timeoutMs: 15_000 })
    } catch (error) {
      this.store.audit('message.markseen_failed', { messageId, error: cleanError(error) })
    }
  }

  /** Send one real file (image/document/audio) with an optional caption. */
  async #sendAttachment(chatId, spec) {
    const raw = String(spec?.path || '').trim()
    const caption = String(spec?.caption || '').trim().slice(0, 500)
    if (!raw) return null
    const base = this.#workspaceFor(chatId)
    let file = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(base, raw)
    if (!isInside(base, file)) {
      await this.#sendSimple(chatId, `这个文件不在你的工作区里，不能发：${raw}`)
      return null
    }
    const sentKey = `${chatId}:${file}`
    if (this.sentFiles.has(sentKey)) return null
    this.sentFiles.add(sentKey)
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      await this.#sendSimple(chatId, `找不到这个文件：${file}`)
      return null
    }
    if (stat.isDirectory()) {
      const packed = this.#packDirectory(file)
      if (!packed) {
        await this.#sendSimple(chatId, `文件夹没能打包：${path.basename(file)}（工作区里要先能写）`)
        return null
      }
      file = packed
      stat = fs.statSync(file)
    }
    if (!stat.isFile()) {
      await this.#sendSimple(chatId, `这不是文件：${file}`)
      return null
    }
    const cap = Math.max(1, Number(this.config.maxAttachmentMb) || 50) * 1024 * 1024
    if (stat.size > cap) {
      await this.#sendSimple(chatId, `文件太大（${(stat.size / 1048576).toFixed(1)}MB），超过 ${this.config.maxAttachmentMb || 50}MB 发不出去。`)
      return null
    }
    try {
      const messageId = await this.rpc.call('send_msg', [
        this.store.state.accountId,
        chatId,
        { file, text: caption || null, filename: path.basename(file) },
      ], { timeoutMs: 180_000 })
      this.store.appendHistory(chatId, {
        id: messageId,
        role: 'me',
        name: this.store.state.displayName,
        text: `（发了文件 ${path.basename(file)}${caption ? `：${caption}` : ''}）`,
        ts: Math.floor(Date.now() / 1000),
      })
      this.store.save()
      this.store.audit('attachment.out', { chatId, file, bytes: stat.size })
      return messageId
    } catch (error) {
      this.sentFiles.delete(sentKey)
      this.store.audit('attachment.error', { chatId, file, error: cleanError(error) })
      await this.#sendSimple(chatId, `文件没发出去：${cleanError(error)}`)
      return null
    }
  }

  /**
   * Zip one folder so it can travel as a single attachment. The archive is
   * written next to the folder (inside the sender's workspace) and the folder
   * itself is left untouched. `tar.gz` is the fallback when zip is missing.
   */
  #packDirectory(dir) {
    const parent = path.dirname(dir)
    const base = path.basename(dir)
    const zip = path.join(parent, `${base}.zip`)
    try {
      fs.rmSync(zip, { force: true })
      const result = spawnSync('zip', ['-r', '-q', '-y', zip, base], { cwd: parent, stdio: 'ignore', timeout: 300_000 })
      if (result.status === 0 && fs.existsSync(zip)) return zip
    } catch {}
    // Not every platform ships `zip` (Windows, some minimal Linux images).
    const seven = path.join(parent, `${base}.zip`)
    try {
      fs.rmSync(seven, { force: true })
      const result = spawnSync('7z', ['a', '-tzip', seven, base], { cwd: parent, stdio: 'ignore', timeout: 300_000 })
      if (result.status === 0 && fs.existsSync(seven)) return seven
    } catch {}
    const tar = path.join(parent, `${base}.tar.gz`)
    try {
      const result = spawnSync('tar', ['-czf', tar, base], { cwd: parent, stdio: 'ignore', timeout: 300_000 })
      if (result.status === 0 && fs.existsSync(tar)) return tar
    } catch {}
    return null
  }

  /**
   * Send the files a friend reply asked for. Every path is resolved against
   * the conversation workspace and refused when it escapes (a trailing `..`,
   * a symlink, or a hallucinated absolute path).
   */
  async #sendFriendFiles(chatId, files) {
    const list = Array.isArray(files) ? files.slice(0, 3) : []
    if (!list.length) return []
    const workspace = realRoot(this.#workspaceFor(chatId))
    const sent = []
    for (const spec of list) {
      const raw = String(spec?.path || '').trim()
      if (!raw) continue
      const absolute = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspace, raw)
      if (!isInside(workspace, absolute)) {
        this.store.audit('attachment.denied', { chatId, file: raw, reason: 'outside-workspace' })
        continue
      }
      const messageId = await this.#sendAttachment(chatId, { path: absolute, caption: spec?.caption })
      if (messageId) sent.push(messageId)
    }
    return sent
  }

  /** Normalised body used to notice the same message going out twice. */
  /**
   * Text that only reports on the turn itself ("done, nothing to add"). The
   * model tends to emit it after storing memory/mood; it is not something a
   * person would say, so it never gets sent.
   */
  #metaOnly(text) {
    const norm = String(text || '').toLowerCase().replace(/[\s。｡.!！?？,，、~～·…:：\-—\"'“”‘’()（）]/g, '')
    if (!norm) return false
    if (/^(已)?(回复|回答|处理|完成|做完|搞定|办完)(完成|完毕|好了)?(没什么|没有|无|没啥)(要|需要)?(补充|说的|说的了|补充的)?(了)?$/.test(norm)) return true
    if (/^(没什么|没有|无|没啥)(要|需要)?(补充|说的|补充的)(了)?$/.test(norm)) return true
    if (/^(done|alldone|nothing(elstoadd|elsetoadd|toadd)|nofurtheraction|nofurthercomment|thatsall|thatisall|nothingmore)$/.test(norm)) return true
    return false
  }

  /** Sentences that only report "I already sent that / nothing to add". */
  #metaSentence(part) {
    const text = String(part || '').trim()
    if (!text || text.length > 90) return false
    const zh = ['已经发出去', '已经说了', '就不重复', '不再重复', '不重复了', '没什么要补充', '没什么补充', '已回复完成', '回复完成', '无需补充', '不再赘述']
    const en = ['already sent', "won't repeat", 'nothing (else )?to add', 'as said above', 'as mentioned above', 'no further comment']
    if (zh.some((k) => text.includes(k))) return true
    return en.some((k) => new RegExp(k, 'i').test(text))
  }

  /** Drop those sentences from a body, keeping whatever real content follows. */
  #stripMetaSentences(text) {
    const body = String(text || '').trim()
    if (!body) return ''
    if (this.#metaSentence(body)) return ''
    const parts = body.split(/(?<=[。！？!?~～])\s*/u).filter(Boolean)
    const keep = parts.filter((part) => !this.#metaSentence(part))
    return keep.join('').trim()
  }

  #normBody(text) {
    return String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  }

  /**
   * Last line of defence against the same text being sent twice (mid-turn text
   * followed by the "final" reply that repeats it, a tool `say` racing the
   * stream, etc.). Returns the text to send, or '' when it already went out.
   */
  #dedupeOutgoing(chatId, text) {
    const key = String(chatId)
    const now = Date.now()
    const log = this.sentBodies.get(key) || []
    const norm = this.#normBody(text)
    if (!norm) return ''
    let out = text
    for (const entry of log) {
      if (now - entry.at > 15 * 60_000) continue
      const other = entry.norm
      if (!other) continue
      if (norm === other) {
        this.store.audit('send.duplicate', { chatId: Number(chatId), kept: other.slice(0, 120) })
        return ''
      }
      // The final reply usually repeats the paragraph that just went out and
      // only adds the [心情]/[记忆] tail: drop it, nothing new was said.
      if (norm.startsWith(other) && norm.length - other.length < 24) {
        this.store.audit('send.duplicate', { chatId: Number(chatId), kept: other.slice(0, 120) })
        return ''
      }
      // Same paragraph said twice with a word or two changed: the model
      // re-emitted its mid-turn text right after a tool call. Only compare
      // sends within a minute, so two genuinely different replies the model
      // makes later in the conversation are never swallowed.
      const gap = now - entry.at
      const ratio = Math.min(norm.length, other.length) / Math.max(norm.length, other.length)
      if (gap < 60_000 && norm.length >= 12 && ratio >= 0.5) {
        const score = this.#similarText(norm, other)
        if (score >= 0.85) {
          this.store.audit('send.duplicate', { chatId: Number(chatId), score: Number(score.toFixed(2)), gap, kept: other.slice(0, 120) })
          return ''
        }
      }
    }
    return out
  }

  /**
   * Longest-common-subsequence ratio: 2*LCS/(lenA+lenB). Character bigrams
   * under-count when the model swaps a word or two, LCS stays high.
   */
  #similarText(a, b) {
    if (!a || !b) return 0
    const m = a.length
    const n = b.length
    if (!m || !n) return 0
    let prev = new Uint16Array(n + 1)
    let cur = new Uint16Array(n + 1)
    for (let i = 1; i <= m; i += 1) {
      const left = a.charCodeAt(i - 1)
      for (let j = 1; j <= n; j += 1) {
        cur[j] = left === b.charCodeAt(j - 1) ? prev[j - 1] + 1 : (prev[j] >= cur[j - 1] ? prev[j] : cur[j - 1])
      }
      const swap = prev
      prev = cur
      cur = swap
    }
    return (2 * prev[n]) / (m + n)
  }

  #rememberSent(chatId, text) {
    const key = String(chatId)
    const log = this.sentBodies.get(key) || []
    log.push({ norm: this.#normBody(text), at: Date.now() })
    while (log.length > 20) log.shift()
    this.sentBodies.set(key, log)
  }

  async #sendSimple(chatId, text, { via = 'reply' } = {}) {
    try {
      let body = this.#dedupeOutgoing(chatId, text)
      if (!body) return null
      const trimmed = this.#stripMetaSentences(body)
      if (!trimmed) {
        this.store.audit('send.meta_dropped', { chatId, via, text: body.slice(0, 160) })
        return null
      }
      if (trimmed !== body) {
        this.store.audit('send.meta_trim', { chatId, via, before: body.slice(0, 160), after: trimmed.slice(0, 160) })
        body = trimmed
      }
      if (this.#metaOnly(body)) {
        this.store.audit('send.meta_dropped', { chatId, via, text: body.slice(0, 120) })
        return null
      }
      text = body
      // Two paths (streamed mid-text and the turn's final reply) can race; the
      // same body must only ever leave once.
      const flightKey = `${chatId}:${this.#normBody(text)}`
      if (this.inflightTexts.has(flightKey)) return null
      this.inflightTexts.add(flightKey)
      try {
        const messageId = await this.rpc.call(
          'send_msg',
          [this.store.state.accountId, chatId, { text }],
          { timeoutMs: 90_000 },
        )
        // Command feedback is plumbing, not conversation: it never enters the
        // chat history the model reads, so it cannot eat the context window.
        if (!this.ephemeralReply) this.store.appendHistory(chatId, {
          id: messageId,
          role: 'me',
          name: this.store.state.displayName,
          text,
          ts: Math.floor(Date.now() / 1000),
          mid: via === 'mid',
          turn: via === 'mid' ? this.thinking.get(String(chatId))?.turn || 0 : 0,
        })
        this.#rememberSent(chatId, text)
        this.lastSentAt.set(String(chatId), Date.now())
        this.store.save()
        // Self-improvement runs in the background, never inside the reply.
        if (!this.ephemeralReply) {
          this.evolveReplies = (this.evolveReplies || 0) + 1
          const every = Math.max(5, Number(this.config.evolveEvery) || 20)
          if (this.evolveReplies >= every && !this.reflecting) {
            setTimeout(() => { this.evolveReflect({ reason: 'auto' }).catch(() => {}) }, 5_000).unref?.()
          }
        }
        return messageId
      } finally {
        this.inflightTexts.delete(flightKey)
      }
    } catch (error) {
      this.store.audit('send.error', { chatId, text: text.slice(0, 200), error: cleanError(error) })
      return null
    }
  }

  // --- scheduled messages -------------------------------------------------

  #schedules() {
    const state = this.store.state
    if (!Array.isArray(state.schedules)) state.schedules = []
    return state.schedules
  }

  /** Schedule a plain message the bot sends later (one-shot or repeating). */
  scheduleMessage({ text, chatId = null, at = 0, afterSeconds = 0, everySeconds = 0, note = '' } = {}) {
    const body = String(text || '').trim()
    if (!body) throw new Error('要发的文字不能为空')
    // Friends may only schedule into the chat they are talking in; the owner
    // assistant may target any chat explicitly.
    const target = Number(
      (this.lastActiveIsOwner ? chatId : null) || this.lastActiveChatId || chatId || this.lastOwnerChatId || 0,
    )
    if (!target || !this.store.state.chats?.[target]) throw new Error('不知道发到哪个会话，请给 chatId')
    const now = Date.now()
    let when = Number(at) || 0
    if (when > 0 && when < 1e12) when *= 1000 // seconds were passed
    if (!when) when = now + Math.max(0, Number(afterSeconds) || 0) * 1000
    const everyMs = Math.max(0, Number(everySeconds) || 0) * 1000
    if (!at && !afterSeconds && !everyMs) throw new Error('给个时间：atIso、afterSeconds 或 everySeconds')
    if (everyMs && everyMs < 30_000) throw new Error('重复间隔至少 30 秒')
    if (when < now - 60_000) throw new Error('这个时间已经过去了')
    const jobs = this.#schedules()
    if (jobs.filter((job) => job.chatId === target).length >= 10) throw new Error('这个会话排的定时消息已经有 10 条了，先取消几条')
    const id = `sch_${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`
    jobs.push({
      id,
      chatId: target,
      text: body.slice(0, 500),
      at: when,
      everyMs,
      note: String(note || '').slice(0, 100),
      createdAt: now,
    })
    this.store.save()
    this.store.audit('schedule.add', { id, chatId: target, at: when, everyMs })
    return { id, chatId: target, at: when, everyMs }
  }

  listSchedules() {
    return this.#schedules()
      .slice()
      .sort((a, b) => a.at - b.at)
      .map(({ id, chatId, text, at, everyMs, note, lastSentAt, lastError }) => ({ id, chatId, text, at, everyMs, note, lastSentAt, lastError }))
  }

  cancelSchedule(idOrPrefix) {
    const key = String(idOrPrefix || '').trim()
    if (!key) throw new Error('要取消哪一条？给个 id')
    const jobs = this.#schedules()
    const job = jobs.find((item) => item.id === key) || jobs.find((item) => item.id.startsWith(key))
    if (!job) throw new Error(`没有这条定时消息：${key}`)
    jobs.splice(jobs.indexOf(job), 1)
    this.store.save()
    this.store.audit('schedule.cancel', { id: job.id, chatId: job.chatId })
    return job
  }

  // Keep contacts.last_seen fresh without sending anything visible: an empty
  // reaction on the chat's last message is a no-op for the reader (it deletes a
  // reaction that never existed) but still counts as activity for the contact.
  async #tickSeen() {
    const seconds = Number(this.config.seenPingSeconds)
    if (!this.running || !this.rpc || !(seconds > 0)) return
    if (Date.now() - this.lastSeenPingAt < seconds * 1000) return
    this.lastSeenPingAt = Date.now()
    const accountId = this.store.state.accountId
    const entries = await this.rpc.call('get_chatlist_entries', [accountId, 0, null, null], { timeoutMs: 20_000 })
    const items = await this.rpc.call('get_chatlist_items_by_entries', [accountId, entries], { timeoutMs: 20_000 })
    let sent = 0
    let failed = 0
    for (const item of Object.values(items || {})) {
      if (item?.kind !== 'ChatListItem') continue
      if (item.chatType !== 'Single' || item.isDeviceChat) continue
      if (!item.lastMessageId) continue
      try {
        // An empty reaction list removes a reaction that never existed: the
        // reader sees nothing, but the core still records contact activity.
        await this.rpc.call('send_reaction', [accountId, item.lastMessageId, []], { timeoutMs: 15_000 })
        sent += 1
      } catch {
        failed += 1
      }
    }
    this.store.audit('seen.ping', { chats: sent, failed })
  }

  async #tickSchedules() {
    if (!this.running) return
    const jobs = this.#schedules()
    if (!jobs.length) return
    const now = Date.now()
    const due = jobs.filter((job) => Number(job.at) <= now)
    if (!due.length) return
    for (const job of due) {
      if (job.everyMs) {
        job.at = now + Number(job.everyMs)
      } else {
        const index = jobs.indexOf(job)
        if (index >= 0) jobs.splice(index, 1)
      }
      this.store.save()
      // Nothing is pre-written: the bot wakes up and decides *then*.
      this.#fireWake(job).catch((error) => {
        job.lastError = cleanError(error)
        this.store.save()
        this.store.audit('schedule.error', { id: job.id, error: cleanError(error) })
      })
    }
  }

  #fireWake(job) {
    if (!this.running) return Promise.resolve()
    const chat = this.store.state.chats?.[job.chatId]
    if (!chat) return Promise.resolve()
    const owner = this.#isOwnerChat(chat.id, chat.addr, chat.fingerprint)
    const intent = String(job.text || job.intent || '')
    this.store.audit('schedule.fire', { id: job.id, chatId: job.chatId, owner })
    const base = (wakePrompt({ chat: this.#identityView(chat), intent, now: nowParts(), owner }))
    const prompt = owner ? base : `${base}\n\n[Your workspace] ${this.#workspaceFor(job.chatId)} (read and write only here; attachments land in inbox/ automatically)`
    return this.#enqueue(async () => {
      if (!this.running) return
      if (owner) await this.#respondOwner(job.chatId, prompt)
      else await this.#respond(job.chatId, prompt)
      job.lastSentAt = Date.now()
      this.store.save()
    })
  }

  /**
   * Download one incoming attachment into the conversation's workspace.
   * Delta Chat hands us message metadata only; `save_msg_file` writes the blob
   * to the path we choose. The relative path is reported back so the chat
   * history (and therefore the agent's prompt) knows where the file is.
   */
  async #receiveAttachment(messageId, message, chatId, addr) {
    const viewType = String(message?.viewType || 'Text')
    const rawName = String(message?.fileName || message?.file || '').trim()
    if (viewType === 'Text' && !rawName) return null
    const stored = this.store.state.chats?.[chatId] || null
    const dir = workspaceFor(this.store.dataDir, this.#workspaceKeyOf(stored || { addr }), chatId)
    try {
      ensureWorkspace(dir)
    } catch (error) {
      this.store.audit('attachment.workspace_failed', { chatId, error: cleanError(error) })
      return null
    }
    const media = ['Image', 'Gif', 'Sticker', 'Video'].includes(viewType)
    const folder = path.join(dir, media ? 'inbox/media' : 'inbox/files')
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
    const target = uniquePath(folder, rawName || `${viewType.toLowerCase() || 'file'}-${messageId}`)
    const accountId = Number(this.store.state.accountId)
    // Metadata from `get_message` only carries the blob name; the payload is
    // downloaded on demand. Without this step `save_msg_file` answers
    // "No file" and the chat is left pointing at dc.db-blobs (unreadable for
    // friends, whose tools may only touch the workspace).
    let source = ''
    try {
      const full = await this.rpc.call('download_full_message', [accountId, messageId], { timeoutMs: 120_000 })
      source = String(full?.file || '')
    } catch (error) {
      this.store.audit('attachment.download_failed', { chatId, messageId, error: cleanError(error) })
    }
    if (!source) source = String(message?.file || '')
    let saved = false
    try {
      await this.rpc.call('save_msg_file', [accountId, messageId, target], { timeoutMs: 120_000 })
      saved = true
    } catch (error) {
      this.store.audit('attachment.receive_failed', { chatId, messageId, error: cleanError(error) })
    }
    if (!saved) {
      // Last resort: copy the blob ourselves. Prefer the absolute path the
      // download gave us, else the account's blob directory.
      const candidates = []
      if (source && path.isAbsolute(source)) candidates.push(source)
      try {
        const dir = await this.rpc.call('get_blob_dir', [accountId], { timeoutMs: 10_000 })
        if (dir && source) candidates.push(path.join(String(dir), path.basename(source)))
      } catch {}
      for (const candidate of candidates) {
        try {
          if (!candidate || !fs.existsSync(candidate)) continue
          fs.copyFileSync(candidate, target)
          saved = true
          this.store.audit('attachment.copied_blob', { chatId, messageId, from: path.basename(candidate) })
          break
        } catch (error) {
          this.store.audit('attachment.copy_failed', { chatId, messageId, error: cleanError(error) })
        }
      }
    }
    if (!saved) return null
    let bytes = 0
    try {
      bytes = fs.statSync(target).size
    } catch {}
    this.store.audit('attachment.in', { chatId, messageId, file: path.basename(target), bytes })
    return { rel: path.relative(dir, target), abs: target, bytes }
  }

  #describeMessage(message) {
    let text = String(message.text || '').trim()
    const viewType = String(message.viewType || 'Text')
    const label = VIEW_LABELS[viewType]
    if (label && viewType !== 'Text') {
      text = text ? `(${label}) ${text}` : `(sent a ${label})`
    }
    const quote = message.quote
    if (quote && quote.kind === 'WithMessage' && quote.text) {
      const author = quote.authorDisplayName || 'them'
      text = `(quoted from ${author}: ${String(quote.text).slice(0, 120)}) ${text}`
    }
    return text.slice(0, 2000)
  }

  #addressedToMe(text, message) {
    const name = this.store.state.displayName || '大肥鱼'
    if (text.includes(name) || text.includes('大肥鱼') || text.includes('肥鱼')) return true
    const quoteAuthor = message.quote?.authorDisplayName
    return Boolean(quoteAuthor && String(quoteAuthor).includes(name))
  }

  #queueReply(chatId, item) {
    if (this.#trySteer(chatId, item, 'friend')) return
    let entry = this.pending.get(chatId)
    if (!entry) {
      entry = { items: [], timer: null }
      this.pending.set(chatId, entry)
    }
    entry.items.push(item)
    if (entry.items.length > 8) entry.items.splice(0, entry.items.length - 8)
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      this.#enqueue(() => this.#respond(chatId)).catch((error) => {
        this.logger?.warn?.(`[delta-chat] reply queue: ${cleanError(error)}`)
      })
    }, Math.max(300, Number(this.config.replyDebounceMs) || 1300))
    this.#maybeInterject(chatId, item, 'friend')
  }

  #queueOwner(chatId, item) {
    this.lastOwnerChatId = Number(chatId) || null
    if (this.#trySteer(chatId, item, 'owner')) return
    let entry = this.pending.get(chatId)
    if (!entry) {
      entry = { items: [], timer: null }
      this.pending.set(chatId, entry)
    }
    entry.items.push(item)
    if (entry.items.length > 6) entry.items.splice(0, entry.items.length - 6)
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      this.#enqueue(() => this.#respondOwner(chatId)).catch((error) => {
        this.logger?.warn?.(`[delta-chat] owner queue: ${cleanError(error)}`)
      })
    }, Math.max(300, Number(this.config.ownerDebounceMs) || 900))
    this.#maybeInterject(chatId, item, 'owner')
  }

  /** Folder key: Autocrypt fingerprint first, address only as fallback. */
  #workspaceKeyOf(chat) {
    const fp = String(chat?.fingerprint || '').trim().toUpperCase()
    if (fp) return fp
    return String(chat?.workspaceAddr || chat?.addr || '').toLowerCase() || 'friend'
  }

  #ownerKey() {
    const fp = String(this.store.state.ownerFingerprint || '').trim().toUpperCase()
    return fp || String(this.store.state.ownerAddr || '').toLowerCase()
  }

  /**
   * Rename `users/<address>` folders to `users/<fingerprint>` so a contact
   * keeps one folder even when the relay address rotates.
   */
  /** Move everything from src into dst without overwriting existing files. */
  #mergeDir(src, dst) {
    let moved = 0
    for (const entry of readdirSync(src)) {
      const from = path.join(src, entry)
      const to = path.join(dst, entry)
      const stat = fs.statSync(from)
      if (!fs.existsSync(to)) {
        renameSync(from, to)
        moved += 1
        continue
      }
      if (!stat.isDirectory() || !fs.statSync(to).isDirectory()) continue
      moved += this.#mergeDir(from, to)
      if (readdirSync(from).length === 0) fs.rmdirSync(from)
    }
    return moved
  }

  async #migrateWorkspaces() {
    const base = path.join(this.store.dataDir, 'users')
    let names = []
    try { names = readdirSync(base) } catch { return }
    const moves = new Map()
    for (const chat of Object.values(this.store.state.chats || {})) {
      const fp = String(chat?.fingerprint || '').trim().toUpperCase()
      const old = String(chat?.workspaceAddr || chat?.addr || '').toLowerCase()
      if (fp && old && old !== fp) moves.set(safeAddress(old), safeAddress(fp))
    }
    const ownerOld = String(this.store.state.ownerAddr || '').toLowerCase()
    const ownerKey = this.#ownerKey()
    if (ownerKey && ownerOld && ownerOld !== ownerKey) moves.set(safeAddress(ownerOld), safeAddress(ownerKey))
    // Folders created before the fingerprint switch may still use uppercase hex.
    for (const name of names) {
      if (/^[0-9A-F]{40}$/.test(name) && name !== name.toLowerCase()) moves.set(name, name.toLowerCase())
    }
    let done = 0
    for (const [from, to] of moves) {
      if (from === to) continue
      const src = path.join(base, from)
      const dst = path.join(base, to)
      if (!names.includes(from)) continue
      try {
        if (!names.includes(to)) {
          renameSync(src, dst)
          names.push(to)
          done += 1
          continue
        }
        done += this.#mergeDir(src, dst)
        if (readdirSync(src).length === 0) fs.rmdirSync(src)
      } catch (error) {
        this.store.audit('workspace.migrate_failed', { from, to, error: cleanError(error) })
      }
    }
    if (done) this.store.audit('workspace.migrated', { count: done })
  }

  /** Resolve a peer's Autocrypt fingerprint by address (chat cache first). */
  async fingerprintOf(addr) {
    const key = String(addr || '').trim().toLowerCase()
    if (!key) return ''
    const chat = this.#chatByAddr(key)
    if (chat?.fingerprint) return String(chat.fingerprint).toUpperCase()
    if (!this.running) return ''
    try {
      const list = await this.rpc.call('get_contacts', [this.account?.id, 0, null], { timeoutMs: 15_000 }) || []
      const hit = (Array.isArray(list) ? list : []).find((item) => String(item.address || '').toLowerCase() === key)
      if (!hit?.id) return ''
      const fp = await this.#peerFingerprint(`addr_${key}`, key, [hit.id])
      if (fp) this.store.audit('key.resolved', { addr: key, fingerprint: fp })
      return fp
    } catch (error) {
      this.store.audit('key.resolve_failed', { addr: key, error: cleanError(error) })
      return ''
    }
  }

  setOwnerFingerprint(fingerprint) {
    const fp = String(fingerprint || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase()
    if (!fp) return this.status()
    if (!/^[0-9A-F]{40}$/.test(fp)) throw new Error(`不是有效的指纹（应为 40 位十六进制）：${fingerprint}`)
    this.store.state.ownerFingerprint = fp
    this.store.state.ownerFingerprints = [...new Set([...(this.store.state.ownerFingerprints || []), fp])]
    const links = this.store.state.keyLinks || (this.store.state.keyLinks = {})
    if (!links[fp]) {
      // Adopt whatever address this key is already known under.
      const known = Object.values(this.store.state.keyLinks || {}).find((value) => !value) ? '' : ''
      void known
    }
    let boundAddr = String(this.store.state.ownerAddr || '').toLowerCase()
    if (!links[fp]) {
      const chat = Object.values(this.store.state.chats || {}).find((item) => String(item?.fingerprint || '').toUpperCase() === fp)
      if (chat?.addr) links[fp] = String(chat.addr)
    }
    if (!boundAddr && links[fp]) {
      this.store.state.ownerAddr = links[fp]
      boundAddr = String(links[fp]).toLowerCase()
    } else if (boundAddr && links[fp] !== boundAddr) links[fp] = boundAddr
    this.store.save()
    this.store.audit('owner.fingerprint', { fingerprint: fp })
    this.#migrateWorkspaces().catch(() => {})
    this.owner.dispose().catch(() => {})
    return this.status()
  }

  /**
   * The owner's own folder: `<dataDir>/users/<owner address>/`. It does not
   * depend on which workspace `/delta_chat_start` was called from, so the bot
   * keeps the same working directory (and the same files) everywhere.
   */
  #ownerWorkspace() {
    const addr = this.store.state.ownerAddr
    // No owner yet: stay at the data root instead of inventing a folder name
    // that would later look like an orphan.
    if (!addr) return this.store.dataDir
    const dir = workspaceFor(this.store.dataDir, this.#ownerKey(), 0)
    try {
      ensureWorkspace(dir)
    } catch (error) {
      this.logger?.warn?.(`[delta-chat] owner workspace ${dir}: ${error?.message || error}`)
    }
    return dir
  }

  /** Working directory, preset and model for agent sessions. */
  #agentEnv() {
    const session = this.session || null
    return {
      cwd: this.config.agentCwd || this.#ownerWorkspace(),
      preset: session?.agentPreset || '',
      selection: this.#configSelection() || session?.selection,
    }
  }

  /** Model picked on the settings page (falls back to DSH's default). */
  #configSelection() {
    const provider = String(this.config.provider || '').trim()
    const model = String(this.config.model || '').trim()
    if (!provider || !model) return null
    const effort = String(this.config.reasoningEffort || '').trim()
    return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
  }

  /** Model for the plugin's own judgements (memory, translation, checks). */
  utilitySelection() {
    const provider = String(this.config.utilityProvider || '').trim()
    const model = String(this.config.utilityModel || '').trim()
    if (!provider || !model) return null
    const effort = String(this.config.utilityReasoningEffort || '').trim()
    return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
  }

  async setUtility(next) {
    const provider = String(next?.provider || '').trim()
    const model = String(next?.model || '').trim()
    const effort = String(next?.reasoningEffort || '').trim()
    if (provider && !model) throw new Error('模型不合法')
    this.config.utilityProvider = provider
    this.config.utilityModel = model
    this.config.utilityReasoningEffort = effort
    this.store.audit('model.utility', { provider, model, reasoningEffort: effort })
    // Bridges built for judgement work must pick the new model up.
    try { await this.memoryAgent?.dispose?.(); this.memoryAgent = null } catch {}
    try { await this.translator?.dispose?.(); this.translator = null } catch {}
    return this.utilitySelection()
  }

  /** Provider/model/effort catalog straight from the Host LLM registry. */
  async modelCatalog() {
    const now = Date.now()
    if (this._catalog && now - this._catalog.at < 30_000) return this._catalog.value
    const value = { groups: [], failures: [] }
    try {
      const llm = serviceOf(this.ctx, 'llm')
      if (!llm?.listProviders) throw new Error('llm 服务不可用')
      for (const provider of llm.listProviders()) {
        try {
          const models = await llm.listModels(provider.id)
          const entries = []
          for (const model of models) {
            let reasoning
            try {
              const info = await llm.resolveModelInfo(provider.id, model.id)
              if (info?.reasoning) {
                reasoning = {
                  efforts: (info.reasoning.efforts || []).map((effort) => ({ id: effort.id, name: effort.name })),
                  ...(info.reasoning.defaultEffort ? { defaultEffort: info.reasoning.defaultEffort } : {}),
                }
              }
            } catch {}
            entries.push({ id: model.id, name: model.name, ...(reasoning ? { reasoning } : {}) })
          }
          if (entries.length) value.groups.push({ id: provider.id, name: provider.name || provider.id, models: entries })
        } catch (error) {
          value.failures.push({ id: provider.id, message: String(error?.message || error) })
        }
      }
    } catch (error) {
      value.failures.push({ id: 'llm', message: String(error?.message || error) })
    }
    this._catalog = { at: now, value }
    return value
  }

  /** The model the settings page shows: config first, then DSH's default. */
  pickedSelection() {
    const picked = this.#configSelection()
    if (picked) return picked
    try {
      const defaults = serviceOf(this.ctx, 'agentDefaultModel')
      const sel = defaults?.currentSelection?.()
      if (sel?.provider && sel?.model) {
        return { provider: sel.provider, model: sel.model, ...(sel.reasoningEffort ? { reasoningEffort: String(sel.reasoningEffort) } : {}) }
      }
    } catch {}
    return null
  }

  /** Persist the settings-page model choice and tell DSH about it too. */
  async setSelection(next) {
    const provider = String(next?.provider || '').trim()
    const model = String(next?.model || '').trim()
    if (!provider || !model) throw new Error('模型不合法')
    const effort = String(next?.reasoningEffort || '').trim()
    this.config.provider = provider
    this.config.model = model
    this.config.reasoningEffort = effort
    const selection = { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
    this.store.audit('model.select', selection)
    try {
      const defaults = serviceOf(this.ctx, 'agentDefaultModel')
      if (defaults?.saveSelection) await defaults.saveSelection(selection)
    } catch (error) {
      this.store.audit('model.save_failed', { error: String(error?.message || error) })
    }
    return selection
  }

  #ownerBridge() {
    const bridge = new OwnerAgentBridge(this.ctx, {
      logger: this.logger,
      ...this.#resumeOpts('owner'),
      onSession: (id) => {
        this.sayTargets.set(String(id), 'owner')
        this.bridges.set(String(id), bridge)
        this.#rememberSession('owner', id)
      },
      onTurns: (turns) => this.#rememberTurns('owner', turns),
      onWorkspaceError: (message) => this.store.audit('workspace.attach_failed', { kind: 'owner', error: message }),
      onMidText: (text) => this.#midText('owner', text),
      topicJudge: (topic) => this.#judgeTopic(this.ownerChatId, topic),
      cwd: this.#agentEnv().cwd,
      workspaceTitle: `${this.#botName()} · 主人（${this.store.state.ownerAddr || '未绑定'}）`,
      preset: this.#agentEnv().preset,
      selection: this.#agentEnv().selection,
      maxTokens: Number(this.config.agentMaxTokens) || 8000,
      timeoutMs: Math.max(30, Number(this.config.agentTimeoutSeconds) || 600) * 1000,
      systemKey: () => `${this.#botName()}|${this.prompts.signature()}|${this.#promptKeyOf(null)}|${this.evolve.stamp()}`,
      onRotate: (id) => this.#archiveRotated(id),
      onResume: (info) => this.store.audit(info.ok ? 'session.resume' : 'session.resume_failed', info),
      sessionTurns: Number(this.config.sessionTurns),
      systemPrompt: () => ownerSystemPrompt(this.#personaFor(null), this.#limitsFor(null), this.#sessionBlock(this.#ownerWorkspace()) + this.#evolveTail(), this.#botName()),
    })
    return bridge
  }

  /**
   * Trigger words: a memory can carry "when this word shows up, look here".
   * Returns a short block for the prompt, or '' when nothing fires.
   */
  #triggerHints(chat, text) {
    if (!chat || !text) return ''
    try {
      const mem = this.#memoryOf(chat)
      const hits = mem.hits(text)
      if (!hits.length) return ''
      const lines = hits.slice(0, 4).map((item) => `- [${item.level === 2 ? '长期' : item.level === 1 ? '中期' : '短期'}] ${item.text}`)
      this.store.audit('memory.trigger_hit', { chatId: chat.chatId, count: hits.length })
      return `\n\n[记忆触发] 对方提到的东西你记得（先看这里，不用再问）：\n${lines.join('\n')}`
    } catch {
      return ''
    }
  }

  /** True when this chat belongs to the owner (public wrapper for tools). */
  isOwnerChat(chatId) {
    const id = Number(chatId)
    if (!id) return false
    const chat = this.store.chat(id)
    if (!chat) return false
    return Boolean(chat.owner || this.#isOwnerChat(id, chat.addr || '', chat.fingerprint || ''))
  }

  /** The owner's workspace folder name, used to scope transcript search. */
  ownerWorkspaceKey() {
    const chat = this.store.chat(this.ownerChatId) || {}
    return String(safeAddress(this.#workspaceKeyOf(chat))).toLowerCase()
  }

  /** Search raw session transcripts for an exact string (paths, GUIDs, errors). */
  async searchTranscripts(query, { limit = 8, chatKey = '' } = {}) {
    const root = path.join(process.env.HOME || os.homedir(), '.dsh', 'sessions')
    const matchDir = chatKey
      ? (name) => name.includes('delta-chat-users-') && name.includes(chatKey)
      : (name) => name.includes('delta-chat')
    return searchSessions({ root, query, limit, matchDir })
  }

  /** The notebook text appended to every system prompt (empty when unused). */
  #evolveTail() {
    const block = evolveBlock(this.evolve.read())
    return block ? `\n\n${block}` : ''
  }

  /** Rules the character has written to itself, newest last. */
  evolveRules() {
    return this.evolve.rules()
  }

  /** Write one lesson to the notebook (the model can call this mid-turn). */
  async evolveNote(text, { via = 'tool' } = {}) {
    const body = String(text || '').replace(/\s+/g, ' ').trim()
    if (body.length < 6) throw new Error('经验太短了，写成一句能照着做的话')
    const result = this.evolve.apply({ add: [body] })
    this.store.audit('evolve.note', { via, chars: body.length, rules: result.after })
    this.#dropAllChatAgents()
    return { rules: result.rules, count: result.after }
  }

  /** Drop a lesson the character no longer believes. */
  async evolveForget(text, { via = 'tool' } = {}) {
    const result = this.evolve.apply({ remove: [String(text || '')] })
    this.store.audit('evolve.forget', { via, rules: result.after })
    this.#dropAllChatAgents()
    return { rules: result.rules, count: result.after }
  }

  /**
   * Self-tuning of the character for one person: the AI may rewrite the
   * managed block inside `users/<key>/persona.md`, which already overrides the
   * global persona for that chat. The user's own words are never touched.
   */
  async evolvePersona(chatId, { add = [], remove = [] } = {}, { via = 'tool' } = {}) {
    const id = Number(chatId)
    const dir = this.#overrideDir(id)
    const file = path.join(dir, 'persona.md')
    fs.mkdirSync(dir, { recursive: true })
    let current = ''
    try { current = fs.readFileSync(file, 'utf8') } catch {}
    if (!current.trim()) current = this.prompts.rawStyle()
    const rules = extractManaged(current)
    const next = mergeRules(rules, { add, remove }, Number(this.config.evolveChars) || 1200)
    const text = replaceManaged(current, next)
    try {
      const hist = path.join(dir, 'history')
      fs.mkdirSync(hist, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      fs.writeFileSync(path.join(hist, `${stamp}-persona.md`), current, 'utf8')
      const files = fs.readdirSync(hist).filter((f) => f.endsWith('-persona.md')).sort()
      for (const old of files.slice(0, Math.max(0, files.length - 5))) {
        try { fs.unlinkSync(path.join(hist, old)) } catch {}
      }
    } catch {}
    fs.writeFileSync(file, text, 'utf8')
    try { fs.unlinkSync(path.join(dir, 'persona.en.md')) } catch {}
    this.#dropPromptAgents(id)
    this.store.audit('evolve.persona', { chatId: id, add: add.length, remove: remove.length, rules: next.length })
    const body = add.map((x) => String(x)).join('\n')
    if (/[\u4e00-\u9fff]/.test(body)) {
      this.#translateUserPrompt(dir, 'persona', text).catch(() => {})
    }
    return { rules: next, path: file }
  }

  /** Recent conversation digest used by the reflection run. */
  #evolveDigest(limit = 30) {
    const lines = []
    const chats = Object.values(this.store.state.chats || {})
    const rows = []
    for (const chat of chats) {
      for (const item of chat.history || []) {
        rows.push({ at: item.at || 0, who: item.role === 'assistant' ? 'me' : (chat.name || chat.addr || 'them'), text: String(item.text || '') })
      }
    }
    rows.sort((a, b) => a.at - b.at)
    for (const row of rows.slice(-limit)) {
      if (!row.text.trim()) continue
      lines.push(`${row.who}: ${row.text.slice(0, 200)}`)
    }
    return lines.join('\n')
  }

  /**
   * Self-improvement: reread what actually happened, then rewrite the
   * notebook (add what worked, drop what did not). Runs in the background on
   * the utility model, at most once per `evolveCooldownHours`.
   */
  async evolveReflect({ force = false, reason = 'auto' } = {}) {
    if (this.reflecting) return { skipped: 'busy' }
    const cooldown = Math.max(1, Number(this.config.evolveCooldownHours) || 6) * 3600_000
    if (!force && Date.now() - (this.lastEvolveAt || 0) < cooldown) return { skipped: 'cooldown' }
    const digest = this.#evolveDigest(30)
    if (digest.length < 80) return { skipped: 'too-little' }
    this.reflecting = true
    this.lastEvolveAt = Date.now()
    try {
      const bridge = this.#memoryBridge()
      const prompt = evolveReflectPrompt({
        notes: this.evolve.read(),
        digest,
        cap: Number(this.config.evolveChars) || 1200,
      })
      const raw = await bridge.ask(prompt, { countTurn: false, timeoutMs: 120_000 })
      const json = parseJsonObject(raw)
      const add = Array.isArray(json?.add) ? json.add.slice(0, 3) : []
      const remove = Array.isArray(json?.remove) ? json.remove.slice(0, 5) : []
      if (!add.length && !remove.length) {
        this.store.audit('evolve.reflect', { reason, skipped: 'empty' })
        return { skipped: 'empty' }
      }
      const result = this.evolve.apply({ add, remove })
      this.store.audit('evolve.reflect', { reason, add: add.length, remove: remove.length, rules: result.after })
      this.#dropAllChatAgents()
      return { added: add.length, removed: remove.length, count: result.after }
    } catch (error) {
      this.store.audit('evolve.reflect_failed', { reason, error: String(error?.message || error) })
      return { error: String(error?.message || error) }
    } finally {
      this.reflecting = false
      this.evolveReplies = 0
    }
  }

  /** Per-session facts that never change: workspace + shared tools folder. */
  #sessionBlock(workspace) {
    const tools = this.#toolsRoot()
    return `[Workspace] ${workspace}
This folder is yours and the only place you may touch: reading, editing and shell work all stay inside it; one step outside is blocked. Attachments they send are saved here and the path is given to you; to send a file, put it here and write one line [attachment] relative/path | a few words. Device info, IP, MAC and hostname are never queried.
[Memory files] ${path.join(workspace, 'memory', 'index.md')}
One small page per person lives under memory/people/; the index says who is remembered and how much. Open a page only when they ask about something old that is not in the current context.
[Tool folder, read-only] ${tools}
This is your toolbox: small programs you can actually run. You may execute them by absolute path (for example ${tools}/weather/w.sh 101300301) and read their files. The folder itself cannot be written or deleted, and file arguments must still point inside your own workspace.
- The catalogue is ${tools}/README.md: one short entry per tool, with the exact command to run. Read it before reaching for a tool you have not used in this conversation - do not guess a command or re-derive what the folder already explains.
- If a tool is missing for the job, say so plainly instead of pretending the result.`

  }

  /** Shared read-only, runnable tools folder (`<dataDir>/tools` by default). */
  #toolsRoot() {
    const dir = String(this.config.friendToolsDir || '').trim()
    if (!dir) return path.join(this.store.dataDir, 'tools')
    return path.isAbsolute(dir) ? dir : path.resolve(this.store.dataDir, dir)
  }

  /**
   * The one folder a friend conversation may touch: `<dataDir>/users/<addr>/`.
   * Created on demand, 0700, with inbox/ and outbox/ inside.
   */
  #workspaceFor(chatId) {
    const chat = this.store.state.chats?.[chatId] || this.store.chat(chatId)
    const dir = workspaceFor(this.store.dataDir, this.#workspaceKeyOf(chat), chatId)
    try {
      ensureWorkspace(dir)
    } catch (error) {
      this.logger?.warn?.(`[delta-chat] workspace ${dir}: ${error?.message || error}`)
    }
    return dir
  }

  /**
   * A Delta Chat account can rotate between transports, so the same person may
   * start writing from a brand new address. Keep the conversation identity
   * (chat id, workspace, owner rights, linked-account merge) stable and just
   * record the new address as an alias.
   */
  #notePeerAddress(chatId, chat, next) {
    const addr = String(next || '').trim().toLowerCase()
    if (!addr) return
    const prev = String(chat.addr || '').trim().toLowerCase()
    if (!prev) {
      chat.addr = addr
      chat.workspaceAddr = chat.workspaceAddr || addr
      return
    }
    if (prev === addr) {
      chat.addr = addr
      chat.workspaceAddr = chat.workspaceAddr || addr
      return
    }
    chat.addr = addr
    chat.addrs = [...new Set([...(chat.addrs || []), prev, addr])]
    if (this.#ownerAddresses().has(prev)) {
      this.store.state.ownerAddrs = [...new Set([...(this.store.state.ownerAddrs || []), addr])]
      this.store.audit('peer.owner_alias', { chatId, from: prev, to: addr })
    }
    for (const rec of Object.values(this.store.state.identities || {})) {
      if (!Array.isArray(rec?.members)) continue
      if (rec.members.some((member) => String(member).toLowerCase() === prev)) {
        rec.members = [...new Set(rec.members.map((member) => (String(member).toLowerCase() === prev ? addr : member)))]
      }
    }
    this.store.audit('peer.addr_changed', { chatId, from: prev, to: addr })
  }

  /** Owner = recognised address, proven conversation, or a known key. */
  /** Public face of the owner check, for tools that are owner-only. */
  chatIsOwner(chatId) {
    const chat = this.store?.chat?.(Number(chatId))
    if (!chat) return false
    return this.#isOwnerChat(Number(chatId), chat.addr, chat.fingerprint)
  }

  #isOwnerChat(chatId, addr, fingerprint = '') {
    if (addr && this.#ownerAddresses().has(String(addr).toLowerCase())) return true
    if (fingerprint && (this.store.state.ownerFingerprints || []).includes(fingerprint)) return true
    return (this.store.state.ownerChatIds || []).map(Number).includes(Number(chatId))
  }

  /** Autocrypt fingerprint of the peer, cached per (chat, address). */
  async #peerFingerprint(chatId, addr, contactIds = []) {
    const key = `${Number(chatId)}:${String(addr || '').toLowerCase()}`
    const cache = this.fpCache || (this.fpCache = new Map())
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.fp
    const contactId = Number(Array.isArray(contactIds) ? contactIds[0] : contactIds)
    if (!Number.isInteger(contactId) || contactId <= 0) return ''
    let info = ''
    try {
      info = String(await this.rpc.call('get_contact_encryption_info', [this.account?.id, contactId], { timeoutMs: 10_000 }) || '')
    } catch (error) {
      this.store.audit('key.info_failed', { chatId, error: cleanError(error) })
      return ''
    }
    // The block lists two fingerprints: ours first, then the contact's.
    const found = info.match(/(?:[0-9A-F]{4}\s+){9}[0-9A-F]{4}/g) || []
    const fp = String(found[1] || found[0] || '').replace(/\s+/g, '').toUpperCase()
    if (!fp) return ''
    cache.set(key, { at: Date.now(), fp })
    return fp
  }

  /**
   * The Autocrypt key is the same person no matter which relay address they
   * show up with (new transport, reinstall, second device). Link the addresses
   * once a shared key is seen, and let owner rights follow the key too.
   */
  #noteFingerprint(chatId, chat, fingerprint) {
    const fp = String(fingerprint || '').trim().toUpperCase()
    if (!fp) return
    chat.fingerprint = fp
    const links = this.store.state.keyLinks || (this.store.state.keyLinks = {})
    const prev = String(links[fp] || '').toLowerCase()
    const addr = String(chat.addr || '').toLowerCase()
    if (!prev) {
      links[fp] = addr
      this.store.save()
      return
    }
    if (prev === addr) return
    this.store.audit('key.alias', { chatId, from: prev, to: addr, fingerprint: fp })
    if (this.#ownerAddresses().has(prev)) {
      this.store.state.ownerAddrs = [...new Set([...(this.store.state.ownerAddrs || []), addr])]
    }
    if ((this.store.state.ownerFingerprints || []).includes(fp)) {
      const ids = new Set((this.store.state.ownerChatIds || []).map(Number))
      ids.add(Number(chatId))
      this.store.state.ownerChatIds = [...ids]
    }
    links[fp] = addr
    const oldChat = this.#chatByAddr(prev)
    if (oldChat && Number(oldChat.chatId) !== Number(chatId)) {
      this.#linkIdentities(prev, addr)
    }
    this.store.save()
  }

  /**
   * Chat agents are created lazily - one per Delta Chat conversation - and
   * disposed when the service stops. A friend agent runs with the friend's
   * workspace as cwd, a full-access session (DSH has no usable OS sandbox on
   * Android, so `workspace-write` would refuse to start a shell) and a
   * deterministic guard that keeps every command and path inside that folder.
   */
  #chatAgent(chatId) {
    const key = String(chatId)
    let bridge = this.chatAgents.get(key)
    if (bridge) return bridge
    const workspace = this.#workspaceFor(chatId)
    const env = this.#agentEnv()
    bridge = new AgentBridge(this.ctx, {
      logger: this.logger,
      cwd: workspace,
      workspaceTitle: `${this.#botName()} · ${this.store.chat(chatId)?.addr || chatId}`,
      preset: env.preset,
      selection: env.selection,
      maxTokens: Number(this.config.agentMaxTokens) || 8000,
      timeoutMs: Math.max(30, Number(this.config.agentTimeoutSeconds) || 600) * 1000,
      sessionPrefix: `delta-chat-friend-${key}`,
      ...this.#resumeOpts(chatId),
      onSession: (id) => {
        this.sayTargets.set(String(id), Number(chatId))
        this.bridges.set(String(id), bridge)
        this.#rememberSession(chatId, id)
      },
      onTurns: (turns) => this.#rememberTurns(chatId, turns),
      onWorkspaceError: (message) => this.store.audit('workspace.attach_failed', { chatId: Number(chatId), error: message }),
      onMidText: (text) => this.#midText(Number(chatId), text),
      topicJudge: (topic) => this.#judgeTopic(Number(chatId), topic),
      permissions: 'danger-full-access',
      sessionTurns: Number(this.config.sessionTurns),
      systemKey: () => `${this.#botName()}|${this.prompts.signature()}|${this.#promptKeyOf(chatId)}|${this.evolve.stamp()}`,
      onRotate: (id) => this.#archiveRotated(id),
      onResume: (info) => this.store.audit(info.ok ? 'session.resume' : 'session.resume_failed', info),
      systemPrompt: () => composeSystemPrompt(this.#personaFor(chatId), this.#limitsFor(chatId), this.#sessionBlock(workspace) + this.#evolveTail(), this.#botName()),
      setup: (agentCtx) => {
        const tools = serviceOf(agentCtx, 'tools')
        if (!tools?.restrict || !tools?.guard) {
          throw new Error('朋友会话拿不到 tools 服务，拒绝在未裁剪的工具面上运行')
        }
        // Friend agents must not get the PTC transport: run_code bypasses tool
        // restrictions, so presentation drops to native before the mask.
        tools.presentAs?.('native')
        tools.restrict({ allow: [...FRIEND_TOOLS] })
        tools.guard((exec) => friendToolGuard(exec, {
          workspace,
          toolsRoot: this.#toolsRoot(),
          onDeny: (name, _exec, reason) => this.store.audit('tool.denied', { chatId, tool: name, reason }),
        }))
      },
    })
    this.chatAgents.set(key, bridge)
    this.store.audit('agent.spawn', { chatId, kind: 'friend', workspace })
    return bridge
  }

  /** The name this deployment goes by; everything user-visible follows it. */
  // --- per-user prompt overrides (/prompts) -------------------------------
  // Layering: users/<key>/<type>.md > prompts/<type>.md > package default.
  #overrideDir(chatId) {
    if (chatId === null || chatId === undefined) return this.#ownerWorkspace()
    const chat = this.store.state.chats?.[chatId]
    if (chat?.owner || this.#isOwnerChat(Number(chatId), chat?.addr || '', chat?.fingerprint || '')) return this.#ownerWorkspace()
    return this.#workspaceFor(Number(chatId))
  }

  #readFileText(file) {
    try { return String(fs.readFileSync(file, 'utf8')).trim() } catch { return '' }
  }

  #fileStamp(file) {
    try { const stat = fs.statSync(file); return `${stat.mtimeMs}:${stat.size}` } catch { return '-' }
  }

  /** User override for one prompt type, English cache preferred. */
  #userPrompt(chatId, type) {
    const dir = this.#overrideDir(chatId)
    const enFile = path.join(dir, `${type}.en.md`)
    const rawFile = path.join(dir, `${type}.md`)
    const raw = this.#readFileText(rawFile)
    const en = this.#readFileText(enFile)
    if (en) {
      const fresh = this.#fileStamp(rawFile) !== '-' ? this.#fileStamp(enFile) >= this.#fileStamp(rawFile) : true
      if (fresh) return en.replace(/^<!--[^>]*-->\s*/, '').trim()
    }
    return raw
  }

  #personaFor(chatId) {
    return this.#userPrompt(chatId, 'persona') || this.prompts.style()
  }

  #limitsFor(chatId) {
    return this.#userPrompt(chatId, 'limits') || this.prompts.limits()
  }

  #promptKeyOf(chatId) {
    const dir = this.#overrideDir(chatId)
    return `${this.#fileStamp(path.join(dir, 'persona.md'))}|${this.#fileStamp(path.join(dir, 'limits.md'))}`
  }

  #botName() {
    return String(this.config.displayName || this.store.state.displayName || '大肥鱼')
  }

  /** Last session used per chat, so a restart continues the same conversation. */
  #sessionRec(key) {
    const state = this.store.state
    if (!state.lastSessions || typeof state.lastSessions !== 'object') state.lastSessions = {}
    return state.lastSessions[String(key)] || null
  }

  #resumeOpts(key) {
    const rec = this.#sessionRec(key)
    if (!rec?.id) return {}
    return { resumeId: String(rec.id), resumeTurns: Number(rec.turns) || 0 }
  }

  #rememberSession(key, id) {
    const state = this.store.state
    if (!state.lastSessions || typeof state.lastSessions !== 'object') state.lastSessions = {}
    state.lastSessions[String(key)] = { ...(state.lastSessions[String(key)] || {}), id: String(id), at: Date.now() }
    this.store.save()
  }

  #rememberTurns(key, turns) {
    const state = this.store.state
    if (!state.lastSessions || typeof state.lastSessions !== 'object') state.lastSessions = {}
    const slot = state.lastSessions[String(key)] || {}
    state.lastSessions[String(key)] = { ...slot, turns: Number(turns) || 0, at: Date.now() }
    this.store.save()
  }

  /**
   * Let the bot change its own things: nickname, avatar picture, persona text.
   * Owner only - a friend must not repaint the assistant everyone else meets.
   */
  async setSelf({ nickname = '', avatar = '', persona = null } = {}) {
    const id = this.store.state.accountId
    const done = []
    if (!id) throw new Error('账号还没有准备好')
    const name = String(nickname || '').trim().slice(0, 40)
    if (name) {
      await this.rpc.call('set_config', [id, 'displayname', name], { timeoutMs: 20_000 })
      this.config.displayName = name
      this.store.state.displayName = name
      this.store.save()
      this.store.audit('self.nickname', { name })
      done.push(`昵称改成「${name}」`)
    }
    const picture = String(avatar || '').trim()
    if (picture) {
      const src = path.resolve(picture)
      if (!fs.existsSync(src)) throw new Error(`找不到这个文件：${src}`)
      const size = fs.statSync(src).size
      if (size > 5 * 1024 * 1024) throw new Error('头像文件超过 5MB，换一张小点的')
      const target = path.join(this.store.dataDir, this.config.avatarFile || 'avatar.png')
      if (src !== target) fs.copyFileSync(src, target)
      await this.rpc.call('set_config', [id, 'selfavatar', target], { timeoutMs: 60_000 })
      this.store.audit('self.avatar', { path: target, bytes: size })
      done.push('换好头像了')
    }
    if (typeof persona === 'string' && persona.trim()) {
      const text = persona.trim()
      if (text.length < 200) throw new Error('人格提示词太短了，少于 200 字基本等于把性格删掉')
      savePersona(this.config, `${text}\n`)
      this.store.audit('self.persona', { chars: text.length })
      this.translatePersona().catch(() => {})
      this.#dropPromptAgents(null)
      done.push(`人格提示词改成 ${text.length} 字（英文版后台重译中，下一条消息生效）`)
    }
    if (!done.length) throw new Error('nothing to change')
    return done.join('；')
  }

  /** Rename one DSH session from its kind and content (cheap, synchronous). */
  #updateSessionTitle(sessionId, chatId, kind = 'friend', extra = '') {
    const id = String(sessionId || '')
    if (!id) return
    const titles = serviceOf(this.ctx, 'sessionTitle')
    if (!titles?.rename) return
    const sessions = serviceOf(this.ctx, 'sessions')
    const session = sessions?.get?.(id)
    if (!session) return
    const chat = chatId ? this.store.chat(chatId) : null
    const title = sessionTitleText({ kind, chat, extra })
    try {
      const current = titles.get?.(session)?.title || ''
      if (current === title) return
      titles.rename(session, title)
      this.store.audit('session.title', { id, kind, title })
    } catch (error) {
      this.store.audit('session.title_failed', { id, kind, error: cleanError(error) })
    }
  }

  #judgeBridge() {
    if (this.judge) return this.judge
    this.judge = new AgentBridge(this.ctx, {
      logger: this.logger,
      ...this.#agentEnv(),
      selection: this.utilitySelection() || this.#agentEnv().selection,
      workspaceTitle: `${this.#botName()} · 话题判断`,
      maxTokens: 200,
      timeoutMs: 60_000,
      sessionPrefix: 'delta-chat-judge',
      grouped: false,
      ...this.#resumeOpts('delta-chat-judge'),
      onSession: (id) => this.#rememberSession('delta-chat-judge', id),
      permissions: 'read-only',
      sessionTurns: 0,
      setup: (agentCtx) => {
        serviceOf(agentCtx, 'tools')?.restrict?.({ allow: [] })
      },
    })
    return this.judge
  }

  /**
   * Ask the judgement model whether `topic` continues the current conversation.
   * Returns true when it looks like an unrelated new subject.
   */
  async #judgeTopic(chatId, topic) {
    const text = String(topic || '').trim()
    if (text.length < 6) return false
    try {
      const chat = this.store.chat(chatId)
      if (!chat) return false
      const view = this.#identityView(chat)
      const recent = (view.history || []).slice(-8)
        .map((m) => `${m.role === 'me' ? 'me' : (m.name || 'them')}: ${String(m.text || '').replace(/\s+/g, ' ').slice(0, 220)}`)
        .join('\n')
      if (!recent) return false
      const prompt = `[Recent conversation]
${recent}

[New message]
${text.slice(0, 800)}

Does the new message continue this conversation (same subject, follow-up, or referring back to it), or is it an unrelated new topic? Answer exactly one word: SAME or NEW.`
      const judge = this.#judgeBridge()
      this.#updateSessionTitle(judge.sessionId, null, 'judge', text)
      const { result } = await this.#askWithContinue(judge, prompt, { countTurn: false })
      const answer = String(result?.text || '').toUpperCase()
      const unrelated = /\bNEW\b/.test(answer) && !/\bSAME\b/.test(answer)
      this.store.audit('session.judge', { chatId: Number(chatId), unrelated, answer: answer.slice(0, 40) })
      return unrelated
    } catch (error) {
      this.store.audit('session.judge_failed', { chatId: Number(chatId), error: cleanError(error) })
      return null
    }
  }

  /** Translator agent; runs only when persona.md changed, then keeps the result on disk. */
  #translatorBridge() {
    if (this.translator) return this.translator
    this.translator = new AgentBridge(this.ctx, {
      logger: this.logger,
      ...this.#agentEnv(),
      selection: this.utilitySelection() || this.#agentEnv().selection,
      workspaceTitle: `${this.#botName()} · 提示词翻译`,
      // Reasoning models spend the budget on thinking before writing a word.
      maxTokens: 12000,
      timeoutMs: 240_000,
      sessionPrefix: 'delta-chat-translate',
      grouped: false,
      ...this.#resumeOpts('delta-chat-translate'),
      onSession: (id) => this.#rememberSession('delta-chat-translate', id),
      permissions: 'read-only',
      sessionTurns: 50,
      systemPrompt: TRANSLATE_RULES,
      setup: (agentCtx) => {
        serviceOf(agentCtx, 'tools')?.restrict?.({ allow: [] })
      },
    })
    return this.translator
  }

  /**
   * persona.md is Chinese; the model reads an English translation. The
   * translation is cached next to the source and regenerated only when the
   * source file changes (mtime+size signature stored in the cache header).
   */
  async translatePersona({ force = false } = {}) {
    if (this.translating) return false
    const jobs = []
    if (force || this.prompts.needsEnglish()) {
      const source = this.prompts.rawStyle()
      if (source) jobs.push({ kind: 'persona', source, stamp: this.prompts.sourceStamp(), save: (text, stamp) => this.prompts.saveEnglish(text, stamp) })
    }
    if (force || this.prompts.needsLimitsEnglish()) {
      const source = this.prompts.rawLimits()
      if (source) jobs.push({ kind: 'limits', source, stamp: this.prompts.limitsSourceStamp(), save: (text, stamp) => this.prompts.saveLimitsEnglish(text, stamp) })
    }
    if (!jobs.length) return false
    this.translating = true
    this.translateError = null
    try {
      const bridge = this.#translatorBridge()
      this.#updateSessionTitle(bridge.sessionId, null, 'translate', jobs.map((job) => `${job.kind}.md`).join(','))
      for (const job of jobs) {
        const chunks = splitForTranslation(job.source)
        this.store.audit('prompt.translate_start', { kind: job.kind, chars: job.source.length, chunks: chunks.length })
        const out = []
        for (let index = 0; index < chunks.length; index += 1) {
          const translated = await this.#translateChunk(bridge, chunks[index], { kind: job.kind, index, total: chunks.length })
          out.push(translated)
          this.store.audit('prompt.translate_chunk', { kind: job.kind, index: index + 1, chars: translated.length })
        }
        const faithful = out.join('\n\n').trim()
        if (faithful.length < 20) throw new Error('translation came back empty')
        const compressed = await this.#compressPrompt(bridge, faithful, job.kind)
        // The persona speaks English now, so a literal "speak Chinese" line
        // would switch the whole voice back; translate that word too.
        const text = stripMarkdown(compressed).replace(/\bChinese\b/g, 'English')
        if (!looksEnglish(text)) throw new Error('translation still contains Chinese')
        const ratio = text.length / Math.max(1, job.source.length)
        if (ratio < 0.35) throw new Error(`translation looks truncated: source ${job.source.length}, result ${text.length}`)
        job.save(text, job.stamp)
        this.store.audit('prompt.translate', { kind: job.kind, chars: text.length, ratio: Number(ratio.toFixed(2)) })
      }
      this.owner?.dispose().catch(() => {})
      this.memoryAgent?.dispose?.().catch(() => {})
      this.#disposeChatAgents().catch(() => {})
      return true
    } catch (error) {
      this.translateError = String(error?.message || error)
      throw error
    } finally {
      this.translating = false
    }
  }

  /** Split a chunk near its middle, preferring paragraph then sentence breaks. */
  #splitInHalf(text) {
    const body = String(text || '')
    const middle = Math.floor(body.length / 2)
    const window = Math.floor(body.length * 0.25)
    const from = Math.max(1, middle - window)
    const to = Math.min(body.length - 1, middle + window)
    const zone = body.slice(from, to)
    const cuts = [/\n\s*\n/g, /\n/g, /[.!?。！？]\s/g, /\s/g]
    for (const cut of cuts) {
      let best = -1
      let match
      while ((match = cut.exec(zone))) best = match.index + match[0].length
      if (best > 0) {
        const at = from + best
        if (at > 40 && body.length - at > 40) return [body.slice(0, at), body.slice(at)]
      }
    }
    const at = Math.max(1, middle)
    return [body.slice(0, at), body.slice(at)]
  }

  /**
   * One chunk, translated completely. When a model keeps answering empty or
   * cut short (usually a token ceiling), halve the chunk and translate each
   * half instead of failing the whole job.
   */
  async #translateChunk(bridge, chunk, { kind, index, total, depth = 0 }) {
    const header = total > 1 ? `(part ${index + 1}/${total}; translate only this part)\n\n` : ''
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const nudge = attempt > 1
        ? '\n\n(The previous answer was empty, cut short, or still in Chinese. Translate this part completely into English, do not omit anything.)'
        : ''
      const result = await bridge.ask(`${TRANSLATE_RULES}\n\n${header}---\n\n${chunk}${nudge}`)
      const text = String(result?.text || '').trim()
      if (text && text.length >= chunk.length * 0.5 && looksEnglish(text)) return text
      this.store.audit('prompt.translate_retry', { kind, index: index + 1, attempt, chars: text.length })
    }
    if (chunk.length > 160 && depth < 6) {
      const [left, right] = this.#splitInHalf(chunk)
      if (left.trim() && right.trim()) {
        this.store.audit('prompt.translate_split', { kind, index: index + 1, depth: depth + 1, chars: chunk.length })
        const first = await this.#translateChunk(bridge, left, { kind, index, total, depth: depth + 1 })
        const second = await this.#translateChunk(bridge, right, { kind, index, total, depth: depth + 1 })
        return `${first}\n\n${second}`
      }
    }
    throw new Error(`第 ${index + 1} 段翻译失败（连续返回空或被截断）`)
  }

  /** Second pass: compress the faithful translation, chunk by chunk. */
  async #compressPrompt(bridge, source, kind) {
    const chunks = splitForTranslation(source)
    const out = []
    for (let index = 0; index < chunks.length; index += 1) {
      const result = await bridge.ask(`${COMPRESS_RULES}\n\n---\n\n${chunks[index]}`)
      let text = String(result?.text || '').trim()
      const ratio = text.length / Math.max(1, chunks[index].length)
      if (!text || !looksEnglish(text) || ratio < 0.45 || ratio > 1.1) {
        this.store.audit('prompt.compress_fallback', { kind, index: index + 1, ratio: Number(ratio.toFixed(2)) })
        text = chunks[index]
      }
      out.push(text)
    }
    return out.join('\n\n').trim()
  }

  /** Translate one piece of prose (memory, mood) into English. */
  async #translateText(text, kind) {
    const source = String(text || '').trim()
    if (!source || !CJK.test(source)) return source
    const bridge = this.#translatorBridge()
    let best = ''
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const nudge = attempt > 1 ? '\n\n(The previous attempt stopped early. Translate the WHOLE text, keep every sentence and detail, do not summarise.)' : ''
      const result = await bridge.ask(`Translate the following ${kind} into natural English. Keep every sentence and every detail - do not summarise, do not stop early. Words the user themselves wrote may stay quoted in the original language. Output only the translation, no notes.\n\n---\n\n${source}${nudge}`)
      const text = String(result?.text || '').trim()
      if (text.length > best.length) best = text
      // Chinese packs more into fewer characters: a complete English version is
      // normally longer than the source, never shorter.
      if (best.length >= source.length) break
    }
    return best || source
  }

  /** Older state (and memories written before the English rule) may still be Chinese. */
  async localizeState() {
    if (this.localizing) return 0
    this.localizing = true
    let changed = 0
    try {
      const chats = Object.values(this.store.state.chats || {})
      const seen = new Set()
      for (const chat of chats) {
        if (!chat) continue
        const keys = ['longMemory', 'memory']
        for (const key of keys) {
          const value = String(chat[key] || '')
          if (!CJK.test(value) || seen.has(`${key}:${value}`)) continue
          seen.add(`${key}:${value}`)
          const translated = await this.#translateText(value, key === 'memory' ? 'chat notes' : 'long-term memory')
          if (translated && translated !== value) {
            chat[key] = translated
            changed += 1
            this.store.audit('state.translated', { chatId: chat.id, field: key, chars: translated.length })
          }
        }
        const mood = String(chat.mood || '')
        if (CJK.test(mood)) {
          const translated = await this.#translateText(mood, 'mood note (10-25 words)')
          if (translated && translated !== mood) {
            chat.mood = translated
            changed += 1
            this.store.audit('state.translated', { chatId: chat.id, field: 'mood', chars: translated.length })
          }
        }
      }
      for (const rec of Object.values(this.store.state.identities || {})) {
        const value = String(rec?.longMemory || '')
        if (!CJK.test(value)) continue
        const translated = await this.#translateText(value, 'long-term memory')
        if (translated && translated !== value) {
          rec.longMemory = translated
          changed += 1
          this.store.audit('state.translated', { field: 'identity.longMemory', chars: translated.length })
        }
      }
      if (changed) this.store.save()
      return changed
    } finally {
      this.localizing = false
    }
  }

  /** Settings page hint: is the English cache fresh, building, or broken? */
  personaStatus() {
    let updatedAt = null
    try {
      updatedAt = fs.statSync(this.prompts.paths().english).mtimeMs
    } catch {}
    return {
      needsEnglish: this.prompts.needsEnglish(),
      translating: Boolean(this.translating),
      error: this.translateError || null,
      updatedAt,
      path: this.prompts.paths().english,
    }
  }

  /** Summarizer agent used only for memory compression; no tools. */
  #memoryBridge() {
    if (this.memoryAgent) return this.memoryAgent
    this.memoryAgent = new AgentBridge(this.ctx, {
      logger: this.logger,
      ...this.#agentEnv(),
      selection: this.utilitySelection() || this.#agentEnv().selection,
      workspaceTitle: `${this.#botName()} · 记忆`,
      maxTokens: 2000,
      timeoutMs: 120_000,
      sessionPrefix: 'delta-chat-memory',
      permissions: 'read-only',
      sessionTurns: 20,
      systemPrompt: MEMORY_RULES,
      setup: (agentCtx) => {
        const tools = serviceOf(agentCtx, 'tools')
        tools?.restrict?.({ allow: [] })
      },
    })
    return this.memoryAgent
  }

  async #memoryAsk(prompt) {
    if (!this.running) throw new Error('service stopped')
    const result = await this.#memoryBridge().ask(prompt, { signal: this.abort?.signal })
    return result?.text || ''
  }

  /**
   * Fold messages that are about to leave the recent window into the rolling
   * memory. Runs in the background so the reply never waits on it.
   */
  #remember(chatId) {
    if (!this.running) return
    const chat = this.store.chat(chatId)
    const view = this.#identityView(chat)
    // Linked accounts share one brain: compress once per identity, not per chat.
    const key = chat.identity || chatId
    this.memory
      .update(view, key)
      .then((updated) => {
        if (!updated) return
        if (view !== chat) {
          const rec = this.store.state.identities?.[chat.identity]
          if (rec) {
            rec.longMemory = view.longMemory
            rec.memoryUpto = Number(view.memoryUpto) || 0
          }
          this.#pruneIdentityHistory(chat.identity, Number(view.memoryUpto) || 0)
        }
        this.store.save()
        this.store.audit('memory.update', { chatId, chars: view.longMemory.length, upto: view.memoryUpto })
      })
      .catch((error) => this.logger?.warn?.(`[delta-chat] memory: ${cleanError(error)}`))
  }

  /** Layered, weighted memory (short -> mid -> long), kept per chat. */
  #memoryOf(chat) {
    const key = String(chat?.chatId ?? chat?.id ?? '')
    let mem = this.memCache.get(key)
    if (mem) return mem
    mem = new LayeredMemory(chat?.mem || null, this.config)
    if (!chat?.mem && chat?.longMemory) {
      for (const item of LayeredMemory.fromString(chat.longMemory, this.config).items) mem.items.push(item)
      mem.settle?.()
    }
    this.memCache.set(key, mem)
    return mem
  }

  /** Time passes + the incoming message touches memories -> weights change. */
  #memoryTurn(chat, incoming = '') {
    if (!chat) return
    const mem = this.#memoryOf(chat)
    const now = Date.now()
    const last = Number(chat.memAt) || now
    const days = Math.min(30, Math.max(0, (now - last) / 86_400_000))
    mem.tick(days)
    const hits = mem.recall(incoming, 6).map((item) => item.id)
    if (hits.length) mem.use(hits)
    const changed = mem.settle()
    chat.mem = mem.toJSON()
    chat.memAt = now
    chat.longMemory = mem.render({ query: incoming, budget: Number(this.config.memBudget) || 2200 })
    this.#writeMemoryFile(chat, mem)
    this.store.save()
    if (hits.length || changed.promoted.length || changed.demoted.length || changed.forgotten.length) {
      this.store.audit('memory.settle', {
        chatId: chat.chatId,
        hits: hits.length,
        stats: mem.stats(),
        promoted: changed.promoted.length,
        demoted: changed.demoted.length,
        forgotten: changed.forgotten.length,
      })
    }
  }

  /** Full memory also lives in the user's workspace, so the prompt can stay small. */
  /** Turn old free-text long memory into weighted items once. */
  #seedMemory() {
    let seeded = 0
    for (const chat of Object.values(this.store.state.chats || {})) {
      if (!chat || chat.mem) continue
      if (!String(chat.longMemory || '').trim()) continue
      const mem = this.#memoryOf(chat)
      if (!mem.items.length) continue
      const changed = mem.settle()
      chat.mem = mem.toJSON()
      chat.memAt = Number(chat.memAt) || Date.now()
      chat.longMemory = mem.render({ budget: Number(this.config.memBudget) || 2200 })
      this.#writeMemoryFile(chat, mem)
      seeded += 1
      if (changed.promoted.length || changed.forgotten.length) {
        this.store.audit('memory.seed', { chatId: chat.chatId, items: mem.items.length, stats: mem.stats() })
      }
    }
    // Refresh the per-person pages even when the items are already there.
    for (const chat of Object.values(this.store.state.chats || {})) {
      if (!chat?.mem) continue
      const mem = this.#memoryOf(chat)
      if (mem.items.length) this.#writeMemoryFile(chat, mem)
    }
    if (seeded) this.store.save()
    return seeded
  }

  #writeMemoryFile(chat, mem) {
    try {
      const dir = path.join(this.#workspaceFor(chat.chatId), 'memory')
      fs.mkdirSync(path.join(dir, 'people'), { recursive: true })
      fs.writeFileSync(path.join(dir, `${safeFileName(String(chat.chatId))}.json`), JSON.stringify(mem.toJSON()))
      // Per-person file: one small page per chat, so a busy thread never bloats
      // the file another thread has to read.
      const key = safeFileName(String(chat.identity || chat.addr || chat.chatId))
      const title = chat.name || chat.addr || `chat ${chat.chatId}`
      fs.writeFileSync(
        path.join(dir, 'people', `${key}.md`),
        `# ${title}\n\n${mem.render({ budget: 6000, perLevel: 24 }) || '(nothing worth keeping yet)'}\n`,
      )
      this.#writeMemoryIndex(dir)
    } catch (error) {
      this.logger?.warn?.(`[delta-chat] memory file: ${cleanError(error)}`)
    }
  }

  /** One index page: who is remembered, roughly how much, and where. */
  #writeMemoryIndex(dir) {
    const lines = ['# Memory index', '', 'Per-person pages live in `people/`.', '']
    for (const chat of Object.values(this.store.state.chats || {})) {
      const mem = chat?.mem ? this.#memoryOf(chat) : null
      if (!mem || !mem.items.length) continue
      const stats = mem.stats()
      const file = safeFileName(String(chat.identity || chat.addr || chat.chatId))
      lines.push(`- ${chat.name || chat.addr || chat.chatId}: ${stats.total} items (long ${stats.long} / mid ${stats.mid} / short ${stats.short}) -> people/${file}.md`)
    }
    fs.writeFileSync(path.join(dir, 'index.md'), `${lines.join('\n')}\n`)
  }

  /** Short "what I think of this person" note, shared across linked accounts. */
  #setMemory(chat, text, triggers = []) {
    const note = String(text || '').trim().slice(0, 240)
    if (!note) return
    const rec = chat.identity ? this.store.state.identities?.[chat.identity] : null
    if (rec) rec.memory = mergeMemoryText([rec.memory, note], 240)
    else chat.memory = note
    const mem = this.#memoryOf(chat)
    mem.add(note, { level: 1, triggers })
    chat.mem = mem.toJSON()
  }

  #chatByAddr(addr) {
    const key = String(addr || '').toLowerCase()
    if (!key) return null
    return Object.values(this.store.state.chats || {}).find((chat) => {
      if (!chat) return false
      if (String(chat.addr || '').toLowerCase() === key) return true
      return (chat.addrs || []).some((item) => String(item).toLowerCase() === key)
    }) || null
  }

  /**
   * Addresses that act as the owner. A second account linked to the owner with
   * /sync is the same person, so it inherits the owner role instead of being
   * treated as a stranger.
   */
  #ownerAddresses() {
    const addresses = new Set()
    const fp = String(this.store.state.ownerFingerprint || '').trim().toUpperCase()
    if (fp) {
      for (const [key, value] of Object.entries(this.store.state.keyLinks || {})) {
        if (String(key).toUpperCase() === fp && value) addresses.add(String(value).toLowerCase())
      }
    }
    const primary = String(this.store.state.ownerAddr || '').trim().toLowerCase()
    if (primary) addresses.add(primary)
    for (const addr of this.store.state.ownerAddrs || []) {
      const value = String(addr || '').trim().toLowerCase()
      if (value) addresses.add(value)
    }
    const linked = primary ? this.#identityOf(primary) : null
    for (const member of linked?.members || []) addresses.add(String(member).trim().toLowerCase())
    return addresses
  }

  #identityOf(addr) {
    const key = String(addr || '').toLowerCase()
    if (!key) return null
    return Object.values(this.store.state.identities || {})
      .find((rec) => Array.isArray(rec.members) && rec.members.includes(key)) || null
  }

  /**
   * The chat as the model should see it: when two addresses are linked, both
   * get the merged transcript and the shared memory, so they are one person.
   */
  #identityView(chat) {
    const id = chat?.identity
    if (!id) return chat
    const rec = this.store.state.identities?.[id]
    if (!rec) return chat
    const chats = Object.values(this.store.state.chats || {}).filter((item) => item && item.identity === id)
    const history = []
    for (const item of chats) {
      if (Array.isArray(item.history)) history.push(...item.history)
    }
    history.sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))
    return {
      ...chat,
      history,
      memory: rec.memory || chat.memory,
      longMemory: rec.longMemory || chat.longMemory,
      memoryUpto: Number(rec.memoryUpto) || 0,
    }
  }

  /**
   * Everything up to `upto` now lives in the shared memory text, so drop the
   * raw copies from both accounts' histories. Otherwise the two transcripts
   * keep the same events twice and the merged window fills with duplicates.
   */
  #pruneIdentityHistory(identity, upto) {
    if (!identity || !upto) return
    for (const chat of Object.values(this.store.state.chats || {})) {
      if (!chat || chat.identity !== identity || !Array.isArray(chat.history)) continue
      const tail = chat.history.slice(-4)
      const fresh = chat.history.filter((entry) => Number(entry.seq) > upto)
      const keep = new Set([...fresh, ...tail])
      chat.history = chat.history.filter((entry) => keep.has(entry))
    }
  }

  /**
   * A step in the middle of a turn is finished and the agent keeps working:
   * send what it just said instead of waiting for the final answer.
   */
  async #midText(target, text) {
    if (!this.running) return
    const chatId = target === 'owner' ? this.ownerChatId || this.lastActiveChatId : Number(target)
    if (!chatId) return
    // Strip [心情]/[记忆]/[附件] lines: those are for the plugin, not the chat.
    const reply = splitReply(text)
    const clean = String(reply.text || '').trim().slice(0, 2000)
    // A mid-turn message may be the only place these were written down.
    if (reply.memory || reply.mood) {
      const chat = this.store.chat(chatId)
      if (reply.memory) this.#setMemory(chat, reply.memory)
      if (reply.mood) this.#rememberMood(chat, reply.mood)
      this.store.save()
    }
    const bridge = target === 'owner' ? this.owner : this.chatAgents.get(String(chatId))
    // "[不回]" is a real decision: the turn may end without any message going out.
    if (reply.skip && !clean && bridge) bridge.skipped = true
    if (clean) {
      const log = this.sayLog.get(chatId) || []
      const last = log[log.length - 1]
      if (!(last && last.text === clean && Date.now() - last.at < 120_000)) {
        try {
          await this.say(clean, { chatId, via: 'mid' })
          if (bridge) bridge.delivered = Number(bridge.delivered || 0) + 1
        } catch (error) {
          this.store.audit('say.mid_error', { chatId, error: cleanError(error) })
        }
      }
    }
    // Files written in a streamed message are sent right here; the final reply
    // must not repeat them (same-turn set), and a failure is reported, not lost.
    for (const spec of reply.files) {
      await this.#sendAttachment(chatId, spec).catch((error) => {
        this.store.audit('attachment.mid_error', { chatId, file: spec?.path, error: cleanError(error) })
      })
    }
  }

  /** Which chat an agent session speaks into (owner agents -> current request). */
  sayTargetFor(sessionId) {
    const value = this.sayTargets.get(String(sessionId || ''))
    if (value === 'owner') return this.ownerChatId || this.lastActiveChatId || null
    return value ?? null
  }

  /**
   * Let an agent say one message *before* its turn finishes. Progress reports
   * and answers to a mid-thought question must not wait for the final text.
   */
  async say(text, { chatId, via = 'tool', sessionId = '' } = {}) {
    if (!this.running) throw new Error('Delta Chat 服务没有在运行')
    const target = Number(chatId || this.lastActiveChatId)
    if (!target) throw new Error('还不知道该发给哪个会话')
    const raw = String(text || '').trim().slice(0, 2000)
    if (!raw) throw new Error('没有可发送的内容')
    // A message may start with (or consist of) [attachment] lines: those send
    // files, the rest is the spoken text. Nothing marker-like leaks to the chat.
    const split = splitReply(raw)
    const clean = String(split.text || '').trim().slice(0, 2000)
    if (split.skip && !clean && !split.files.length) return { chatId: target, messageId: null, skipped: true }
    let messageId = null
    if (clean) messageId = await this.#sendSimple(target, clean, { via })
    for (const spec of split.files) await this.#sendAttachment(target, spec)
    const log = this.sayLog.get(target) || []
    if (clean) log.push({ text: clean, at: Date.now() })
    while (log.length > 8) log.shift()
    this.sayLog.set(target, log)
    this.store.audit('say.out', { chatId: target, chars: clean.length, via, files: split.files.length })
    // Speaking through the tool counts as "the turn said something", so
    // delta_chat_end_turn afterwards is legitimate instead of refused.
    const spoken = this.bridges.get(String(sessionId || ''))
    if (spoken && clean && !split.skip) spoken.delivered = Number(spoken.delivered || 0) + 1
    return { chatId: target, messageId }
  }

  /**
   * Metadata the model used to write inline ("[心情] 好困") is now a tool call,
   * so nothing it says in the chat can be mistaken for a note.
   */
  async note(kind, text, { chatId, via = 'tool', sessionId = '', triggers = [] } = {}) {
    const target = Number(chatId || this.lastActiveChatId)
    const chat = target ? this.store.chat(target) : null
    if (!chat) throw new Error('还不知道是哪个会话')
    const value = String(text || '').replace(/\s+/g, ' ').trim()
    if (!value) throw new Error('内容是空的')
    if (kind === 'mood') {
      const bridge = this.bridges.get(String(sessionId || ''))
      // "Early" means nothing actually reached the chat this turn: a streamed
      // block may have been [不回] or deduped, which is not "it spoke".
      const early = Boolean(bridge && Number(bridge.delivered || 0) === 0)
      this.#rememberMood(chat, value.slice(0, 120))
      // A mood note with nothing spoken means it chose silence on purpose:
      // ending the turn right after that is legitimate, not a swallowed reply.
      if (early && bridge) bridge.skipped = true
      this.store.audit(early ? 'note.early' : 'note.mood', { chatId: target, chars: value.length, via })
      // Said something, then recorded the mood: that is the end of the turn.
      // Ending it here is what "note last" means without asking the model to
      // press the stop button by itself.
      if (!early && bridge) setTimeout(() => { try { bridge.endTurn('mood-after-speech') } catch {} }, 0)
      return { kind, chatId: target, text: value.slice(0, 120), early }
    }
    if (kind === 'memory') {
      this.#setMemory(chat, value.slice(0, 240), triggers)
      this.store.audit('note.memory', { chatId: target, chars: value.length, via, triggers: (triggers || []).length })
      return { kind, chatId: target, text: value.slice(0, 240) }
    }
    throw new Error(`不认识的类别：${kind}`)
  }

  /** Let the chat subagent end its own turn (delta_chat_end_turn). */
  endTurn(sessionId, reason = 'done') {
    const bridge = this.bridges.get(String(sessionId || ''))
    if (!bridge) return false
    // Ending before anything went out would swallow the whole turn: the model
    // then sends nothing and the user sees silence. Tell it to speak first.
    if (!bridge.delivered && !bridge.skipped) {
      this.store.audit('turn.end_refused', { sessionId: String(sessionId), reason: String(reason).slice(0, 60) })
      return 'empty'
    }
    // Cancel on the next tick: the tool reply must reach the model first,
    // otherwise it records "Error: tool call aborted" and the model retries.
    setTimeout(() => { try { bridge.endTurn(reason) } catch {} }, 50)
    try { this.store.audit('turn.end_by_tool', { sessionId: String(sessionId), reason }) } catch {}
    return true
  }

  /**
   * Judge/title/translate sessions are one-off helpers: their transcripts are
   * just "SAME" or a title. They clutter the ungrouped bucket, so each start
   * hides the ones left from earlier runs (archived, still recallable).
   */
  async #archiveStaleUtility() {
    const registry = serviceOf(this.ctx, 'workspaceRegistry')
    if (!registry?.archiveSession) return 0
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    const root = path.join(home, 'sessions')
    const live = new Set([this.judge?.sessionId, this.translator?.sessionId].filter(Boolean))
    const ids = []
    try {
      for (const group of fs.readdirSync(root, { withFileTypes: true })) {
        if (!group.isDirectory()) continue
        for (const entry of fs.readdirSync(path.join(root, group.name), { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          if (!/^delta-chat-(?:judge|title|translate)-/.test(entry.name)) continue
          if (live.has(entry.name)) continue
          ids.push(entry.name)
        }
      }
    } catch {
      return 0
    }
    for (const id of ids) {
      try { await registry.archiveSession(id, { stopActivity: true }) } catch {}
    }
    if (ids.length) this.store.audit('session.archive_utility', { count: ids.length })
    return ids.length
  }

  /** Resume the sessions remembered from the last run (owner + every chat). */
  async #prewarmSessions() {
    if (!this.running) return
    const sessions = this.store.state.lastSessions || {}
    for (const key of Object.keys(sessions)) {
      if (!this.running) return
      try {
        if (key === 'owner') {
          if (!this.owner) this.owner = this.#ownerBridge()
          await this.owner.ensure({ topic: '' })
        } else {
          const chatId = Number(key)
          if (!Number.isFinite(chatId) || !this.store.state.chats?.[chatId]) continue
          await this.#chatAgent(chatId).ensure({ topic: '' })
        }
      } catch (error) {
        this.store.audit('session.prewarm_failed', { key, error: cleanError(error) })
      }
    }
  }

  /**
   * Would this final text just repeat what the agent already said mid-turn?
   * Compared on character bigrams so paraphrases of the same paragraph count.
   */
  #echoOfSay(chatId, text) {
    const log = this.sayLog.get(Number(chatId))
    if (!log?.length) return null
    const grams = (value) => {
      const norm = String(value || '').replace(/[\s\p{P}\p{S}]+/gu, '')
      const set = new Set()
      for (let index = 0; index < norm.length - 1; index += 1) set.add(norm.slice(index, index + 2))
      return { size: norm.length, set }
    }
    const mine = grams(text)
    if (mine.size < 10) return null
    const now = Date.now()
    for (const entry of log) {
      if (now - entry.at > 15 * 60_000) continue
      const other = grams(entry.text)
      if (other.size < 10) continue
      const small = mine.set.size <= other.set.size ? mine.set : other.set
      const big = small === mine.set ? other.set : mine.set
      let common = 0
      for (const gram of small) if (big.has(gram)) common += 1
      const score = common / Math.max(1, small.size)
      // Only drop when it is essentially the same message. A longer final text
      // may carry real new content on top of the paragraph already sent.
      if (score >= 0.5 && mine.size <= other.size * 1.15) return { score, said: entry.text.slice(0, 120) }
    }
    return null
  }

  /** Drop final-reply parts that only repeat an earlier mid-turn message. */
  #dropEchoes(chatId, messages) {
    const kept = []
    for (const text of messages) {
      const echo = this.#echoOfSay(chatId, text)
      if (echo) {
        this.store.audit('reply.echo', { chatId, score: Number(echo.score.toFixed(2)), said: echo.said })
        continue
      }
      kept.push(text)
    }
    return kept
  }

  /** Public read-only view of a chat as the model sees it (identity merged). */
  chatView(chatOrId) {
    const chat = chatOrId && typeof chatOrId === 'object' ? chatOrId : this.store.chat(chatOrId)
    return this.#identityView(chat)
  }

  #findChatByHint(hint, senderAddr, excludeChatId) {
    const needle = String(hint || '').trim().toLowerCase()
    if (!needle) return null
    const self = String(senderAddr || '').toLowerCase()
    const chats = Object.values(this.store.state.chats || {}).filter((chat) => {
      if (!chat || chat.isGroup || !chat.addr) return false
      if (String(chat.addr).toLowerCase() === self) return false
      return String(chat.chatId) !== String(excludeChatId)
    })
    const exact = chats.find((chat) => String(chat.name || '').toLowerCase() === needle)
    if (exact) return exact
    const byAddr = chats.find((chat) => {
      const addr = String(chat.addr).toLowerCase()
      return addr === needle || addr.split('@')[0] === needle
    })
    if (byAddr) return byAddr
    return chats.find((chat) => String(chat.name || '').toLowerCase().includes(needle)) || null
  }

  /** Merge two addresses into one identity (one brain, two accounts). */
  #linkIdentities(addrA, addrB) {
    const a = String(addrA || '').toLowerCase()
    const b = String(addrB || '').toLowerCase()
    if (!a || !b || a === b) return null
    const identities = this.store.state.identities || (this.store.state.identities = {})
    const recA = this.#identityOf(a)
    const recB = this.#identityOf(b)
    const chatA = this.#chatByAddr(a)
    const chatB = this.#chatByAddr(b)
    let rec = recA || recB
    if (!rec) {
      rec = {
        id: `id_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        createdAt: Date.now(),
        members: [],
        memory: '',
        longMemory: '',
        memoryUpto: 0,
      }
      identities[rec.id] = rec
    }
    const longCap = Math.max(200, Number(this.config.memoryChars) || 3000)
    if (recA && recB && recA.id !== recB.id) {
      rec.members = [...new Set([...recA.members, ...recB.members])]
      rec.memory = mergeMemoryText([recA.memory, recB.memory, chatA?.memory, chatB?.memory], 240)
      rec.longMemory = mergeMemoryText([recA.longMemory, recB.longMemory, chatA?.longMemory, chatB?.longMemory], longCap)
      rec.memoryUpto = Math.max(Number(recA.memoryUpto) || 0, Number(recB.memoryUpto) || 0)
      for (const item of Object.values(this.store.state.chats || {})) {
        if (item.identity === recB.id) item.identity = rec.id
      }
      delete identities[recB.id]
    }
    rec.members = [...new Set([...(rec.members || []), a, b])]
    rec.memory = mergeMemoryText([rec.memory, chatA?.memory, chatB?.memory], 240)
    rec.longMemory = mergeMemoryText([rec.longMemory, chatA?.longMemory, chatB?.longMemory], longCap)
    if (chatA) chatA.identity = rec.id
    if (chatB) chatB.identity = rec.id
    this.store.save()
    this.store.audit('identity.link', { id: rec.id, members: rec.members })
    return rec
  }

  async #maybeLink(chatId, sender, isOwner, text) {
    if (parseUnlinkCommand(text)) {
      await this.#unlinkIdentity(chatId, sender)
      return true
    }
    if (wantsSyncInvite(text)) {
      await this.#issueSyncInvite(chatId, sender)
      return true
    }
    const code = parseSyncCommand(text)
    if (code) {
      await this.#confirmLink(chatId, sender, code)
      return true
    }
    const hint = detectLinkRequest(text)
    if (!hint) return false
    const target = this.#findChatByHint(hint, sender, chatId)
    if (!target) {
      await this.#sendSimple(chatId, `我这儿没有叫「${hint}」的私聊记录。让 TA 先给我发条消息，或者直接告诉我地址？`)
      return true
    }
    const same = this.#identityOf(sender)
    if (same && same.members.includes(String(target.addr).toLowerCase())) {
      await this.#sendSimple(chatId, `「${target.name}」和你的记忆本来就是通的。`)
      return true
    }
    if (isOwner) {
      const rec = this.#linkIdentities(sender, target.addr)
      const peer = target.chatId !== chatId ? target.chatId : null
      await this.#sendSimple(chatId, `好，从现在起「${target.name}」和你是同一个人了，记忆互通${rec ? '' : '（没连上，稍后再试）'}。`)
      if (peer) await this.#sendSimple(peer, `主人说你是 TA 的另一个号，记忆已经同步。以后跟谁聊都算同一个人。`)
      return true
    }
    for (const [codeKey, pending] of this.pendingLinks) {
      if (pending.from === sender && pending.to === String(target.addr).toLowerCase() && Date.now() - pending.at < 10 * 60_000) {
        await this.#sendSimple(target.chatId, `还是刚才那个请求：确认是你本人，回 /sync ${codeKey}（10 分钟内有效）。`)
        await this.#sendSimple(chatId, `已经再催了「${target.name}」一次，等 TA 确认。`)
        return true
      }
    }
    const newCode = String(Math.floor(100000 + Math.random() * 900000))
    this.pendingLinks.set(newCode, {
      from: sender,
      to: String(target.addr).toLowerCase(),
      fromChatId: chatId,
      toChatId: target.chatId,
      at: Date.now(),
    })
    const requester = this.store.state.chats?.[chatId]?.name || sender
    await this.#sendSimple(chatId, `行，但得对方点头：确认码我发给「${target.name}」了，TA 回 /sync 码 之后你们的记忆才会同步。`)
    await this.#sendSimple(target.chatId, `「${requester}」说你是 TA 的另一个号，想跟你的记忆同步。如果是你本人，回 /sync ${newCode}（10 分钟内有效）；不是就忽略。`)
    return true
  }

  /** A one-time code the user can forward themselves, so no name matching is needed. */
  async #issueSyncInvite(chatId, sender) {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    let code = ''
    for (let i = 0; i < 6; i += 1) code += alphabet[Math.floor(Math.random() * alphabet.length)]
    this.syncInvites.set(code, { from: sender, fromChatId: chatId, at: Date.now() })
    this.store.audit('identity.invite', { from: sender, code })
    await this.#sendSimple(
      chatId,
      `同步邀请码：${code}（10 分钟内有效，只能用一次）。把这个码发给对方，让 TA 在我这儿发「/sync ${code}」，我就把你们认成同一个人。`,
    )
  }

  async #confirmLink(chatId, sender, code) {
    const invite = this.syncInvites.get(code)
    if (invite) {
      this.syncInvites.delete(code)
      if (Date.now() - invite.at > 10 * 60_000) {
        await this.#sendSimple(chatId, '这个同步码已经过期了，让我再发一个新的吧。')
        return
      }
      if (invite.from === sender) {
        await this.#sendSimple(chatId, '这是你自己的同步码，得发给另一个号，让 TA 来确认。')
        return
      }
      const rec = this.#linkIdentities(invite.from, sender)
      this.store.audit('identity.link', { via: 'invite', members: [invite.from, sender] })
      await this.#sendSimple(chatId, `好，我用「${this.store.state.chats?.[invite.fromChatId]?.name || invite.from}」的邀请码把你俩认成同一个人了，记忆从现在起共通。`)
      if (invite.fromChatId !== chatId) {
        await this.#sendSimple(invite.fromChatId, `对方用你的同步码确认了${rec ? '' : '（没连上，稍后再试）'}，你们的记忆已经同步成一个。`)
      }
      return
    }
    const pending = this.pendingLinks.get(code)
    if (!pending || pending.to !== sender || Date.now() - pending.at > 10 * 60_000) {
      await this.#sendSimple(chatId, '确认码不对，或者已经过期了。')
      return
    }
    this.pendingLinks.delete(code)
    this.#linkIdentities(pending.from, pending.to)
    await this.#sendSimple(chatId, '好，记忆同步好了。从现在起你俩在我这儿是同一个人。')
    if (pending.fromChatId !== chatId) {
      await this.#sendSimple(pending.fromChatId, '对方确认了，你们的记忆已经同步成一个。')
    }
    return true
  }

  async #unlinkIdentity(chatId, sender) {
    const rec = this.#identityOf(sender)
    if (!rec) {
      await this.#sendSimple(chatId, '你现在没跟谁同步过记忆。')
      return
    }
    rec.members = rec.members.filter((member) => member !== sender)
    const chat = this.store.chat(chatId)
    chat.identity = ''
    if (rec.memory) chat.memory = rec.memory
    if (rec.longMemory) {
      chat.longMemory = rec.longMemory
      chat.memoryUpto = Number(rec.memoryUpto) || chat.memoryUpto
    }
    const identities = this.store.state.identities || {}
    if (rec.members.length <= 1) {
      for (const item of Object.values(this.store.state.chats || {})) {
        if (item.identity === rec.id) item.identity = ''
      }
      delete identities[rec.id]
    }
    this.store.save()
    this.store.audit('identity.unlink', { id: rec.id, addr: sender })
    await this.#sendSimple(chatId, '解开了，从现在起各记各的。之前的记忆我还留着。')
  }

  /** The exact system prompt the next chat agent would receive. */
  systemPromptFor(kind = 'friend', chatId = null) {
    const target = chatId || this.lastActiveChatId || Object.keys(this.store.state.chats || {})[0] || 0
    let block = ''
    try {
      const workspace = kind === 'owner' ? this.#ownerWorkspace() : this.#workspaceFor(target)
      block = this.#sessionBlock(workspace)
    } catch (error) {
      this.logger?.warn?.(`[delta-chat] prompt preview: ${cleanError(error)}`)
    }
    return kind === 'owner'
      ? ownerSystemPrompt(this.#personaFor(null), this.#limitsFor(null), block, this.#botName())
      : composeSystemPrompt(this.#personaFor(target), this.#limitsFor(target), block, this.#botName())
  }

  async #disposeChatAgents() {
    this.bridges.clear()
    this.memoryAgent = null
    const bridges = [...this.chatAgents.values()]
    this.chatAgents.clear()
    return Promise.allSettled(bridges.map((bridge) => bridge.dispose()))
  }


  #ownerPrompt(chat, items) {
    // Two linked owner accounts are one person: the prompt sees both transcripts.
    const view = this.#identityView(chat)
    const lines = [
      '[Messages the owner just sent on Delta Chat]',
      ...items.map((item) => `owner: ${item.text}`),
      '',
      '[Recent chat]',
      formatTranscript(view, this.memory.keep),
      memoryBlock(view),
      '',
      `[How you feel right now] ${moodLine({ chat: view })}`,
      '',
      'Now answer the owner: finish the work first, then report briefly in your own voice.',
    ]
    return (lines.join('\n'))
  }

  async #respondOwner(chatId, wake = null) {
    this.#ensureEnglish()
    this.#beginThinking(chatId)
    let answered = false
    try {
      answered = await this.#respondOwnerTask(chatId, wake)
    } finally {
      this.#endThinking(chatId, answered, 'owner')
    }
  }

  /** Empty output is not a dead end: nudge the same agent with "继续". */
  async #askWithContinue(bridge, prompt, { signal, countTurn = true, topic = '' } = {}) {
    const limit = Math.max(0, Math.min(5, Number(this.config.continueRetries ?? 2)))
    const extLimit = Math.max(0, Math.min(5, Number(this.config.timeoutExtensions ?? 2)))
    const minutes = Math.max(1, Math.round((Number(this.config.agentTimeoutSeconds) || 600) / 60))
    const nudge = String(this.config.continueText || 'continue')
    let result = { text: '', tools: [] }
    let lastError = null
    let used = 0
    let extensions = 0
    let resetForContext = false
    let next = { prompt, countTurn, topic }
    for (;;) {
      try {
        result = await bridge.ask(next.prompt, {
          signal,
          countTurn: next.countTurn,
          topic: next.topic,
        })
        lastError = null
        if (result?.interrupted) {
          this.store.audit('reply.breaker', { chatId: bridge.chatId ?? null, reason: result.reason, chars: String(result.text || '').length })
        }
      } catch (error) {
        // An abort is the user/service stopping: never retry that.
        const reason = cleanError(error)
        if (/aborted/i.test(String(error?.message || error))) throw error
        // The session ran out of context window: throw the old session away and
        // answer once more from a fresh one (the prompt carries what matters).
        if (!resetForContext && /context|too long|maximum|token|window|上下文|超长|上限/i.test(reason)) {
          resetForContext = true
          this.store.audit('reply.context_reset', { chatId: this.ownerChatId, error: reason })
          try { await bridge.dispose() } catch {}
          next = { prompt, countTurn, topic }
          continue
        }
        lastError = error
        result = { text: '', tools: [] }
      }
      // The model sometimes echoes the nudge back as its answer ("continue"),
      // which would be sent to the chat as a meaningless line: treat it as empty.
      const say = String(result?.text || '').trim()
      if (say && say.toLowerCase() === String(next.prompt || '').trim().toLowerCase() && next.prompt !== prompt) {
        this.store.audit('reply.nudge_echo', { chatId: this.ownerChatId, chars: say.length })
        result = { ...(result || {}), text: '' }
      }
      if (String(result?.text || '').trim()) break
      // A turn that ended on delta_chat_note (or already spoke mid-turn) is
      // finished on purpose: nudging it with "continue" would just make it
      // answer the same thing over and over.
      if (bridge.turnEnded || bridge.cancelled) {
        this.store.audit('reply.settled', { chatId: this.ownerChatId, via: bridge.turnEnded ? 'end-tool' : 'cancelled' })
        break
      }
      if (bridge.midDelivered > 0) {
        this.store.audit('reply.settled', { chatId: this.ownerChatId, via: 'streamed' })
        break
      }
      const timedOut = Boolean(lastError && /超时|timeout/i.test(cleanError(lastError)))
      if (timedOut && extensions < extLimit) {
        extensions += 1
        this.store.audit('reply.timeout_continue', { extension: extensions, limit: extLimit, minutes, chatId: this.ownerChatId })
        next = { prompt: timeoutPrompt(minutes), countTurn: false, topic: '' }
        continue
      }
      if (used >= limit) break
      used += 1
      this.store.audit('reply.continue', {
        used,
        limit,
        chatId: this.ownerChatId,
        after: lastError ? cleanError(lastError) : 'empty',
      })
      next = { prompt: nudge, countTurn: false, topic: '' }
    }
    // Still nothing after every nudge and the last attempt was an error: let the
    // caller show its fallback instead of sending an empty message.
    if (lastError && !String(result?.text || '').trim()) throw lastError
    return { result, continues: used }
  }

  async #respondOwnerTask(chatId, wake = null) {
    if (!this.running) return
    this.lastActiveChatId = chatId
    this.lastActiveIsOwner = true
    let items = []
    if (!wake) {
      const entry = this.pending.get(chatId)
      if (!entry) return
      this.pending.delete(chatId)
      if (entry.timer) clearTimeout(entry.timer)
      items = entry.items.slice(-4)
      if (!items.length) return
      if (items.some((item) => wantsSilence(item.text))) {
        this.store.audit('owner.skip', { chatId, reason: 'explicit-silence' })
        this.store.save()
        return
      }
    }
    const chat = this.store.chat(chatId)
    this.#memoryTurn(chat, items.map((item) => item.text).join('\n'))
    this.ownerChatId = chatId
    const signal = this.abort?.signal
    this.store.audit('owner.task', { chatId, wake: Boolean(wake), text: items.map((item) => item.text).join(' | ').slice(0, 500) })
    const ownerHints = this.#triggerHints(chat, items.map((item) => String(item.text || '')).join('\n'))

    let result
    let reply = { text: '', mood: '', memory: '', files: [] }
    try {
      result = (await this.#askWithContinue(this.owner, (wake || this.#ownerPrompt(chat, items)) + ownerHints, { signal, topic: items.map((item) => item.text).join('\n') })).result
      // The turn ended by itself (note / end_turn): do not nudge it again.
      // Unless it ended before anything went out - then the text it wrote is
      // salvaged below instead of leaving the owner with silence.
      if (this.owner.turnEnded || this.owner.cancelled) {
        const leftover = String(result?.text || '').trim()
        const spoke = Number(this.owner.delivered || 0) > 0 || Boolean(this.owner.skipped)
        if (!this.owner.turnEnded || spoke || !leftover) {
          this.store.audit('owner.settled', { chatId, via: 'end-tool' })
          return
        }
        this.store.audit('owner.salvaged', { chatId, chars: leftover.length })
      }
      this.store.state.lastThought = result.tools.length
        ? `${wake ? '主动找主人' : '主人任务'}：用了 ${result.tools.map((tool) => tool.name).join('、')}`
        : (wake ? '主动找主人' : '主人在闲聊')
      reply = splitReply(result.text || '')
      this.store.audit('owner.result', {
        chatId,
        tools: result.tools.map((tool) => tool.name),
        chars: reply.text.length,
        mood: reply.mood,
      })
    } catch (error) {
      if (/aborted/.test(String(error?.message || error))) return
      this.store.audit('owner.error', { chatId, error: cleanError(error) })
      this.#setError(`主人任务失败：${cleanError(error)}`)
      try {
        result = (await this.#askWithContinue(this.owner, String(this.config.continueText || 'continue'), { signal, countTurn: false })).result
        reply = splitReply(result.text || '')
      } catch (retryError) {
        if (!/aborted/.test(String(retryError?.message || ''))) {
          // Do not announce the failure to the owner: the next wake-up tries
          // again, and a canned "I got stuck" line only pollutes the chat.
          this.store.audit('owner.retry_failed', { chatId, error: cleanError(retryError) })
        }
        return
      }
    }

    const messages = ownerMessages(reply.text)
    const attachments = reply.files || []
    if (!messages.length && !attachments.length) {
      // The model chose to stay silent (acknowledgement, "don't reply", etc.).
      this.#setMemory(chat, reply.memory)
      this.#rememberMood(chat, reply.mood)
      this.store.audit('owner.skip', { chatId, tools: result.tools.map((tool) => tool.name) })
      this.store.save()
      return
    }

    // Every assistant message was already streamed out by the event hook, so
    // there is nothing left to say here: only attachments are still pending.
    const streamed = Number(this.owner?.midDelivered || 0) > 0
    const kept = streamed ? [] : this.#dropEchoes(chatId, messages)
    if (!kept.length && !attachments.length) {
      this.#setMemory(chat, reply.memory)
      this.#rememberMood(chat, reply.mood)
      this.store.state.stats.replies += 1
      this.store.state.stats.ownerReplies += 1
      this.store.audit('owner.skip', { chatId, reason: streamed ? 'streamed' : 'echo-of-say' })
      this.store.save()
      return
    }
    const sent = []
    for (const attachment of attachments) {
      const messageId = await this.#sendAttachment(chatId, attachment)
      if (messageId) sent.push(messageId)
    }
    for (let index = 0; index < kept.length; index += 1) {
      if (!this.running) break
      try {
        const messageId = await this.rpc.call(
          'send_msg',
          [this.store.state.accountId, chatId, { text: kept[index] }],
          { timeoutMs: 90_000 },
        )
        sent.push(messageId)
        this.store.appendHistory(chatId, {
          id: messageId,
          role: 'me',
          name: this.store.state.displayName,
          text: kept[index],
          ts: Math.floor(Date.now() / 1000),
        })
        this.store.audit('owner.out', { chatId, messageId, text: kept[index].slice(0, 300) })
      } catch (error) {
        this.store.audit('owner.send_error', { chatId, error: cleanError(error) })
        this.#setError(`发送失败：${cleanError(error)}`)
        break
      }
    }
    if (sent.length) {
      this.#setMemory(chat, reply.memory)
      this.#rememberMood(chat, reply.mood)
      this.store.state.stats.replies += 1
      this.store.state.stats.ownerReplies += 1
      this.store.state.lastError = null
      this.store.save()
      this.#remember(chatId)
    }
    return sent.length > 0
  }

  /**
   * Public entry for the DSH tool: send a real file to the owner's chat.
   * Falls back to the chat that most recently asked the owner agent something.
   */
  async sendFile(file, { caption = '', chatId = null } = {}) {
    if (!this.running) throw new Error('Delta Chat 服务没在运行，先 delta_chat_start')
    const target = Number(chatId || this.lastOwnerChatId || 0)
    if (!target) throw new Error('不知道发给哪个会话：先给大肥鱼发一条消息，再让我发文件')
    const messageId = await this.#sendAttachment(target, { path: file, caption })
    return { chatId: target, messageId: messageId || null }
  }

  /**
   * Mark a chat as busy so a second incoming message can be steered into the
   * running turn (and, when steering is unavailable, acknowledged instead).
   */
  #beginThinking(chatId) {
    this.turnSeq = (Number(this.turnSeq) || 0) + 1
    this.sentFiles.delete(String(chatId))
    this.thinking.set(String(chatId), {
      turn: this.turnSeq,
      startedAt: Date.now(),
      lastInterjectAt: 0,
      /** Messages pushed into this turn via agent.steer(). */
      steered: [],
    })
  }

  /**
   * Drop the busy marker. Anything steered into the turn but left unanswered
   * (error, timeout, model stayed silent) is queued again, so steering can
   * never silently swallow a message.
   */
  #endThinking(chatId, answered = false, kind = 'friend') {
    const key = String(chatId)
    const entry = this.thinking.get(key)
    const sessionId = kind === 'owner' ? this.owner?.sessionId : this.chatAgents.get(key)?.sessionId
    if (sessionId) setTimeout(() => { try { this.#updateSessionTitle(sessionId, chatId, kind) } catch {} }, 250)
    this.thinking.delete(key)
    // One turn = one history entry: fold the streamed segments of this turn
    // into a single "me" line instead of several near-duplicate ones.
    if (entry?.turn) this.#mergeMidHistory(chatId, entry.turn)
    const steered = entry?.steered || []
    if (!steered.length) return
    // A steered interjection was handed to the running turn on purpose: the
    // model has already been told about it, so it is never re-thought as a
    // fresh turn afterwards. It stays in the transcript for context.
    this.store.audit('steer.settled', { chatId: Number(chatId), count: steered.length })
  }

  /** Fold this turn's streamed messages into the first one they produced. */
  #mergeMidHistory(chatId, turn) {
    const chat = this.store.state.chats?.[chatId]
    const history = chat?.history
    if (!Array.isArray(history)) return 0
    const parts = history.filter((item) => item.mid && Number(item.turn) === Number(turn))
    if (parts.length <= 1) return 0
    // The last segment is what the turn ended with; earlier fragments are
    // already contained in it (or were superseded), so only that one stays.
    const keep = parts[parts.length - 1]
    const drop = new Set(parts.slice(0, -1))
    chat.history = history.filter((item) => !drop.has(item))
    this.store.save()
    this.store.audit('history.merge', { chatId: Number(chatId), turn, parts: parts.length, kept: keep.seq })
    return parts.length - 1
  }

  #ownerSteerText(item) {
    return [
      '[The owner just added something while this turn is still running]',
      `owner: ${item.text}`,
      '',
      'First answer this line directly in one or two sentences (as body text - it goes out immediately), then continue the current turn without starting over; if it asks a question, answer it instead of only noting it.',
    ].join('\n')
  }

  #friendSteerText(chat, item) {
    const name = chat?.name || '对方'
    return [
      `[${name} just added something while this turn is still unanswered]`,
      `${name}：${item.text}`,
      '',
      'First answer this line directly in one or two sentences (as body text - it goes out immediately), then continue this turn without starting over; if it asks a question, answer it.',
    ].join('\n')
  }

  /**
   * Busy send, for real: `followup` always starts a new turn, so a message
   * arriving mid-turn is pushed into the running one with `agent.steer()` -
   * the driver claims it at its next step boundary. Returns false when there
   * is nothing running to steer, and the caller falls back to queuing.
   */
  #trySteer(chatId, item, kind) {
    const key = String(chatId)
    const busy = this.thinking.get(key)
    if (!busy) return false
    if (Number(this.lastActiveChatId) !== Number(chatId)) return false
    const bridge = kind === 'owner' ? this.owner : this.chatAgents.get(key)
    if (!bridge) return false
    const text = kind === 'owner' ? this.#ownerSteerText(item) : this.#friendSteerText(this.store.chat(chatId), item)
    if (!bridge.steer(text)) return false
    busy.steered.push({ item, at: Date.now() })
    this.store.state.stats.steers = (this.store.state.stats.steers || 0) + 1
    this.store.save()
    this.store.audit(kind === 'owner' ? 'owner.steer' : 'reply.steer', {
      chatId,
      text: String(item?.text || '').slice(0, 300),
    })
    return true
  }

  /**
   * While a reply is still being generated (model call time), a new
   * message would otherwise sit in silence for many seconds. Send one short
   * acknowledgement right away, at most once per window, without touching the
   * serialized reply queue.
   */
  #maybeInterject(chatId, item, kind) {
    if (!this.running) return
    const key = String(chatId)
    const busy = this.thinking.get(key)
    if (!busy) return
    const now = Date.now()
    if (now - busy.startedAt < 3500) return
    if (now - busy.lastInterjectAt < 20_000) return
    busy.lastInterjectAt = now
    const text = interjectLine(kind)
    this.rpc
      .call('send_msg', [this.store.state.accountId, chatId, { text }], { timeoutMs: 90_000 })
      .then((messageId) => {
        this.store.appendHistory(chatId, {
          id: messageId,
          role: 'me',
          name: this.store.state.displayName,
          text,
          ts: Math.floor(Date.now() / 1000),
        })
        this.store.state.stats.interjections = (this.store.state.stats.interjections || 0) + 1
        this.store.save()
        this.store.audit('message.interject', { chatId, messageId, text, kind, queued: String(item?.text || '').slice(0, 120) })
      })
      .catch((error) => this.store.audit('interject.error', { chatId, error: cleanError(error) }))
  }

  #enqueue(task) {
    this.work = this.work.then(task).catch((error) => {
      this.store.audit('error.stack', { message: cleanError(error), stack: String(error?.stack || '').slice(0, 1200) })
      if (!/aborted/.test(String(error?.message || error))) this.#setError(`回复失败：${cleanError(error)}`)
    })
    return this.work
  }

  /** No English cache yet (fresh install or persona edited): build it in the background. */
  #ensureEnglish() {
    if (this.translating || (!this.prompts.needsEnglish() && !this.prompts.needsLimitsEnglish())) return
    this.translatePersona()
      .catch((error) => this.logger?.warn?.(`[delta-chat] prompt translate failed: ${cleanError(error)}`))
      .finally(() => { this.localizeState().catch(() => {}) })
  }

  async #respond(chatId, wake = null) {
    this.#ensureEnglish()
    this.#beginThinking(chatId)
    let answered = false
    try {
      answered = await this.#respondTask(chatId, wake)
    } finally {
      this.#endThinking(chatId, answered, 'friend')
    }
  }

  async #respondTask(chatId, wake = null) {
    if (!this.running) return
    this.lastActiveChatId = chatId
    this.lastActiveIsOwner = false
    let items = []
    if (!wake) {
      const entry = this.pending.get(chatId)
      if (!entry) return
      this.pending.delete(chatId)
      if (entry.timer) clearTimeout(entry.timer)
      items = entry.items.slice(-4)
      if (!items.length) return
    }
    const chat = this.store.chat(chatId)
    this.#memoryTurn(chat, items.map((item) => item.text).join('\n'))
    if (!wake && items.some((item) => wantsSilence(item.text))) {
      this.store.audit('reply.skip', { chatId, reason: 'explicit-silence' })
      this.store.save()
      return
    }
    const signal = this.abort?.signal
    const now = nowParts()

    // The chat agent decides on its own whether it needs the web: it runs the
    // search/fetch tools itself instead of the service pre-planning a query.
    const agent = this.#chatAgent(chatId)
    let result = null
    try {
      const incomingText = items.map((item) => String(item.text || '')).join('\n')
      const hints = this.#triggerHints(chat, incomingText)
      result = (await this.#askWithContinue(agent, (wake || friendPrompt({ chat: this.#identityView(chat), items, now })) + hints, { signal, topic: incomingText })).result
      if (agent.turnEnded || agent.cancelled) {
        const leftover = String(result?.text || '').trim()
        const spoke = Number(agent.delivered || 0) > 0 || Boolean(agent.skipped)
        if (!agent.turnEnded || spoke || !leftover) {
          this.store.audit('reply.settled', { chatId, via: 'end-tool' })
          return
        }
        this.store.audit('reply.salvaged', { chatId, chars: leftover.length })
      }
    } catch (error) {
      if (/aborted/.test(String(error?.message || error))) return
      this.store.audit('reply.error', { chatId, error: cleanError(error) })
      try {
        result = (await this.#askWithContinue(agent, String(this.config.continueText || 'continue'), { signal, countTurn: false })).result
      } catch (retryError) {
        if (/aborted/.test(String(retryError?.message || ''))) return
        this.store.audit('reply.retry_failed', { chatId, error: cleanError(retryError) })
        if (!this.config.fallbackOnError) {
          this.#setError(`生成回复失败：${cleanError(retryError)}`)
          return
        }
      }
      if (!result) {
        this.#setError('生成回复失败：子智能体没有返回内容')
        return
      }
    }

    let reply
    if (result && result.text) {
      reply = parseReply(result.text)
      const tools = result.tools.map((tool) => tool.name)
      if (tools.some((name) => name === 'web_search' || name === 'web_fetch')) {
        this.store.state.stats.searches += 1
      }
      this.store.state.lastThought = (tools.length ? `查了：${tools.join('、')}` : reply.mood || '接着聊').slice(0, 300)
      this.store.audit('reply', {
        chatId,
        tools,
        parsed: reply.parsed,
        chars: result.text.length,
        mood: reply.mood,
      })
    } else {
      if (!this.config.fallbackOnError) {
        this.#setError('生成回复失败：子智能体没有返回内容')
        return
      }
      reply = {
        messages: fallbackMessages(chat),
        memory: '',
        mood: '',
      }
    }
    const messages = reply.messages || []
    const files = reply.files || []
    if (!messages.length && !files.length) {
      // Staying quiet is fine, but a bare [记忆]/[心情] line still lands.
      this.#setMemory(chat, reply.memory)
      this.#rememberMood(chat, reply.mood)
      this.store.audit('reply.skip', { chatId })
      this.store.save()
      return
    }

    const streamed = Number(this.chatAgents.get(String(chatId))?.midDelivered || 0) > 0
    const kept = streamed ? [] : this.#dropEchoes(chatId, messages)
    if (!kept.length && !files.length) {
      this.#setMemory(chat, reply.memory)
      this.#rememberMood(chat, reply.mood)
      this.store.state.stats.replies += 1
      this.store.audit('reply.skip', { chatId, reason: streamed ? 'streamed' : 'echo-of-say' })
      this.store.save()
      return
    }
    const sent = []
    for (const fileId of await this.#sendFriendFiles(chatId, files)) sent.push({ id: fileId })
    for (let index = 0; index < kept.length; index += 1) {
      if (!this.running) break
      const text = kept[index]
      try {
        const messageId = await this.rpc.call(
          'send_msg',
          [this.store.state.accountId, chatId, { text }],
          { timeoutMs: 90_000 },
        )
        sent.push({ id: messageId, text })
        this.store.appendHistory(chatId, { id: messageId, role: 'me', name: this.store.state.displayName, text, ts: Math.floor(Date.now() / 1000) })
        this.store.audit('message.out', { chatId, messageId, text: text.slice(0, 300) })
      } catch (error) {
        this.store.audit('send.error', { chatId, text: text.slice(0, 200), error: cleanError(error) })
        this.#setError(`发送失败：${cleanError(error)}`)
        break
      }
    }
    if (sent.length) {
      this.store.state.stats.replies += 1
      this.#setMemory(chat, reply.memory)
      this.#rememberMood(chat, reply.mood)
      chat.lastReplyAt = Date.now()
      this.store.state.lastError = null
      this.store.save()
      this.#remember(chatId)
    }
    return sent.length > 0
  }

  inQuietHours(date = new Date()) {
    const hour = nowParts(date).hour
    const start = Number(this.config.quietStart)
    const end = Number(this.config.quietEnd)
    if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return false
    if (start > end) return hour >= start || hour < end
    return hour >= start && hour < end
  }

  /** Minutes this chat waits between wake-ups; the model may stretch or shrink it. */
  /**
   * This chat's own rhythm, in minutes. A direction picked once keeps that
   * interval until the model picks another one: 20 -> later -> 40 -> (same or
   * nothing) -> 40 -> still 40.
   */
  #wakeInterval(chat = null) {
    const min = Math.max(1, Number(this.config.wakeMinMinutes) || 1)
    const fallback = Math.max(min, Number(this.config.wakeEveryMinutes) || 20)
    if (!chat) return fallback
    return Math.max(min, Number(chat.wakeEveryMinutes) || fallback)
  }

  /**
   * Point this chat's clock at its next wake-up. `minutes` is a one-shot
   * answer to "when do I want to look at this chat again?" - it does not
   * change the default rhythm, so a single "soon" cannot pin a chat to one
   * minute forever.
   */
  #scheduleWake(chat, minutes = 0) {
    const min = Math.max(1, Number(this.config.wakeMinMinutes) || 1)
    if (minutes > 0) {
      // A chosen interval is remembered for this chat, so the next wake-up
      // keeps it until the model chooses again.
      chat.wakeEveryMinutes = Math.max(min, Math.min(24 * 60, Math.round(minutes)))
    }
    const step = Number(chat.wakeEveryMinutes) || this.#wakeInterval(chat)
    chat.nextWakeAt = Date.now() + step * 60_000
    this.store.save()
    return step
  }

  /**
   * The bot only picks a direction, never a number: "look again sooner" means
   * half the usual wait, "later" means one and a half times. The settings page
   * owns the rhythm (and the fastest allowed), so the bot cannot pin a chat to
   * one minute forever.
   */
  wakeUp({ chatId, direction, sessionId } = {}) {
    const target = chatId ?? this.sayTargetFor(sessionId)
    const chat = this.store.chat(Number(target))
    if (!chat) throw new Error('会话不存在')
    const way = String(direction || '').trim().toLowerCase()
    if (!['sooner', 'later', 'same'].includes(way)) throw new Error('只能选 sooner、later 或 same')
    const base = this.#wakeInterval(chat)
    const min = Math.max(1, Number(this.config.wakeMinMinutes) || 1)
    // "same" is the explicit "no opinion": keep this chat's current interval.
    const want = way === 'same' ? base : way === 'sooner' ? base / 2 : base * 1.5
    const step = Math.max(min, Math.min(24 * 60, Math.round(want)))
    this.#scheduleWake(chat, step)
    this.store.audit('wake.set', { chatId: chat.chatId, direction: way, base, minutes: step })
    return { step, base }
  }

  async #tickProactive() {
    if (!this.running || !this.config.proactive) return
    if (this.inQuietHours()) return
    const now = Date.now()
    // Every chat keeps its own clock; they do not share one queue.
    const chats = Object.values(this.store.state.chats || {}).filter((chat) => {
      return !chat.isGroup && Boolean(chat.history?.length)
    })
    for (const chat of chats) {
      const at = Number(chat.nextWakeAt) || 0
      if (!at) {
        // A chat that has never been woken starts counting now, not instantly.
        this.#scheduleWake(chat)
        continue
      }
      if (at > now) continue
      // A chat that just had a real exchange does not need a free moment yet:
      // give it a fresh interval instead of asking "should I say anything?".
      const lastTouch = Math.max(Number(chat.lastIncomingAt) || 0, Number(chat.lastReplyAt) || 0)
      if (now - lastTouch < 3 * 60_000) {
        this.#scheduleWake(chat)
        continue
      }
      chat.lastProactiveAskAt = now
      this.#scheduleWake(chat)
      const idleMinutes = (now - Math.max(chat.lastIncomingAt || 0, chat.lastReplyAt || 0)) / 60_000
      // Do not await: one long owner turn must not hold up the other chats
      // whose clocks came due in the same tick (the queue still serialises).
      const wake = this.#isOwnerChat(chat.chatId, chat.addr) ? this.#wakeOwner(chat, idleMinutes) : this.#wakeFriend(chat, idleMinutes)
      wake.catch((error) => this.store.audit('proactive.error', { chatId: chat.chatId, error: cleanError(error) }))
    }
  }

  async #wakeOwner(chat, idleMinutes) {
    const now = Date.now()
    const recentIncoming = (chat.history || []).filter((item) => item.role === 'friend' && now / 1000 - Number(item.ts || 0) < 2 * 3600)
    const busy = recentIncoming.some((item) => /在忙|忙呢|忙着|开会|在开车|开车呢|先不聊|晚点说|回头聊|别打扰|别吵|没空/.test(String(item.text || '')))
    if (busy) {
      this.store.audit('proactive.skip', { chatId: chat.chatId, reason: 'owner-busy' })
      this.store.save()
      return
    }
    const prompt = carePrompt({ chat: this.#identityView(chat), now: nowParts(), idleMinutes })
    this.store.audit('proactive.ask', { chatId: chat.chatId, kind: 'owner', idleMinutes: Math.round(idleMinutes) })
    await this.#enqueue(async () => {
      if (!this.running) return
      this.store.state.stats.care = (this.store.state.stats.care || 0) + 1
      this.store.state.careLastAt = Date.now()
      this.store.save()
      await this.#respondOwner(chat.chatId, prompt)
    })
  }

  async #wakeFriend(chat, idleMinutes) {
    await this.#enqueue(async () => {
      if (!this.running) return
      let reply
      let tools = []
      try {
        const agent = this.#chatAgent(chat.chatId)
        const result = await agent.ask(
          (proactivePrompt({ chat: this.#identityView(chat), now: nowParts(), idleMinutes })),
          { signal: this.abort?.signal },
        )
        reply = parseReply(result.text || '')
        tools = result.tools.map((tool) => tool.name)
        if (tools.some((name) => name === 'web_search' || name === 'web_fetch')) {
          this.store.state.stats.searches += 1
        }
      } catch (error) {
        this.store.audit('proactive.error', { chatId: chat.chatId, error: cleanError(error) })
        return
      }
      const streamedNow = Number(this.chatAgents.get(String(chat.chatId))?.midDelivered || 0) > 0
      const kept = streamedNow ? [] : this.#dropEchoes(chat.chatId, reply.messages || [])
      if (reply.skip || !kept.length) {
        if (tools.length) this.store.audit('proactive.own', { chatId: chat.chatId, tools: tools.slice(0, 6) })
        this.#setMemory(chat, reply.memory)
        this.#rememberMood(chat, reply.mood)
        this.store.save()
        return
      }
      const sent = []
      for (let index = 0; index < kept.length; index += 1) {
        try {
          const messageId = await this.rpc.call('send_msg', [this.store.state.accountId, chat.chatId, { text: kept[index] }], { timeoutMs: 90_000 })
          sent.push(messageId)
          this.store.appendHistory(chat.chatId, {
            id: messageId,
            role: 'me',
            name: this.store.state.displayName,
            text: kept[index],
            ts: Math.floor(Date.now() / 1000),
          })
        } catch (error) {
          this.store.audit('proactive.send_error', { chatId: chat.chatId, error: cleanError(error) })
          break
        }
      }
      if (sent.length) {
        chat.lastProactiveAt = Date.now()
        this.store.state.proactiveLastAt = Date.now()
        this.store.state.stats.proactive += 1
        this.#setMemory(chat, reply.memory)
        this.#rememberMood(chat, reply.mood)
        this.store.save()
        this.store.audit('proactive.sent', { chatId: chat.chatId, count: sent.length })
        this.#remember(chat.chatId)
      }
    })
  }

  /** Persist the mood the model reported; it is per-chat so friends feel different. */
  #rememberMood(chat, mood) {
    const text = String(mood || '').replace(/\s+/g, ' ').trim().slice(0, 160)
    if (!text) return
    chat.mood = text
    chat.moodAt = Math.floor(Date.now() / 1000)
    this.store.state.mood = { text, chatId: chat.chatId ?? null, at: chat.moodAt }
  }

  /** Current mood phrase for a chat (for prompts/status/debugging). */
  moodText(chat) {
    return moodLine({ chat })
  }

  #setError(message) {
    const text = cleanError(message)
    this.store.state.lastError = text
    this.store.state.stats.errors += 1
    this.store.save()
    this.store.audit('error', { message: text })
    this.logger?.warn?.(`[delta-chat] ${text}`)
  }

  #clearTimers() {
    if (this.proactiveTimer) clearInterval(this.proactiveTimer)
    this.proactiveTimer = null
    if (this.scheduleTimer) clearInterval(this.scheduleTimer)
    this.scheduleTimer = null
    if (this.seenTimer) clearInterval(this.seenTimer)
    this.seenTimer = null
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    this.pending.clear()
  }

  async stop({ explicit = true } = {}) {
    if (explicit) {
      if (this.retry.timer) {
        clearTimeout(this.retry.timer)
        this.retry.timer = null
      }
      this.store.load()
      this.store.state.desiredRunning = false
      this.store.save()
    }
    if (this.starting) await this.starting.catch(() => {})
    if (!this.rpc && !this.running) return this.status()
    this.stopping = true
    this.running = false
    if (this.abort) this.abort.abort()
    this.#clearTimers()
    this.store.audit('service.stop', { accountId: this.store.state.accountId })
    this.store.state.lastStoppedAt = Date.now()
    this.store.save()
    // Kill the Delta Chat core before waiting on the owner agent. If cleanup
    // runs during a plugin reload, an agent disposal that hangs must never
    // leave an orphan RPC process holding accounts.lock.
    const rpc = this.rpc
    this.rpc = null
    if (rpc) {
      try { await rpc.call('stop_io_for_all_accounts', [], { timeoutMs: 3000 }) } catch {}
      await rpc.stop().catch(() => {})
    }
    // Sessions are archived only here: one batch at shutdown, never per reply.
    const finished = [
      this.owner?.sessionId,
      this.memoryAgent?.sessionId,
      ...[...this.chatAgents.values()].map((bridge) => bridge.sessionId),
    ].filter(Boolean)
    await Promise.race([
      Promise.allSettled([
        this.owner.dispose().catch(() => {}),
        this.memoryAgent?.dispose?.().catch(() => {}),
        this.translator?.dispose?.().catch(() => {}),
        this.#disposeChatAgents(),
      ]),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ])
    this.translator = null
    if (explicit) {
      // Everything 大肥鱼 ever left behind: this run's agents plus any earlier
      // bubbles, including those that ended up in "未分组".
      const all = new Set([...finished, ...this.#bubbleSessionIds()])
      await this.#archiveSessions([...all])
    }
    this.account = null
    this.startedAt = null
    return this.status()
  }

  /**
   * Session ids that belong to 大肥鱼, read from DSH's session storage: every
   * folder is `<workspace-key>/<session-id>/`, and our sessions are the ones
   * titled `delta-chat-*` (owner / friend-N / memory / translate).
   */
  #bubbleSessionIds() {
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    const root = path.join(home, 'sessions')
    const ids = []
    let groups = []
    try {
      groups = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    } catch {
      return ids
    }
    for (const group of groups) {
      let entries = []
      try {
        entries = fs.readdirSync(path.join(root, group.name), { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name.startsWith('delta-chat-')) ids.push(entry.name)
      }
    }
    return ids
  }

  /** Archive one session that a chat just rotated away from (not on shutdown). */
  async #archiveRotated(sessionId) {
    if (this.stopping) return
    const registry = serviceOf(this.ctx, 'workspaceRegistry')
    if (!registry?.archiveSession) return
    try {
      await registry.archiveSession(String(sessionId), { stopActivity: true })
      this.store.audit('session.archive_rotate', { id: String(sessionId) })
    } catch (error) {
      this.store.audit('session.archive_rotate_failed', { id: String(sessionId), error: cleanError(error) })
    }
  }

  /** Hide the sessions this run left behind (called from stop only). */
  async #archiveSessions(ids) {
    const registry = serviceOf(this.ctx, 'workspaceRegistry')
    if (!registry?.archiveSession || !ids?.length) return 0
    let done = 0
    for (const id of ids) {
      try {
        await registry.archiveSession(String(id), { stopActivity: true })
        done += 1
      } catch {}
    }
    try { this.store.audit('session.archive', { count: done, total: ids.length }) } catch {}
    return done
  }

  /** Debug: what the registry thinks about this run's sessions. */
  workspaceReport() {
    const registry = serviceOf(this.ctx, 'workspaceRegistry')
    if (!registry?.list) return { error: 'no registry' }
    const ids = [
      this.owner?.sessionId,
      this.memoryAgent?.sessionId,
      ...[...this.chatAgents.values()].map((bridge) => bridge.sessionId),
    ].filter(Boolean).map(String)
    return {
      sessions: ids,
      workspaces: registry.list().map((ws) => ({
        id: String(ws.id),
        path: ws.path,
        count: ws.record?.sessionIds?.length ?? null,
        listed: (ws.sessionIds || []).map(String),
      })),
    }
  }

  status() {
    if (!this.running) this.store.load()
    const chats = Object.values(this.store.state.chats).filter((chat) => chat.history.length > 0)
    const running = this.running
    const addr = this.store.state.addr
    const invite = this.store.state.invite
    return {
      running,
      startedAt: this.startedAt,
      accountId: this.store.state.accountId,
      addr,
      invite,
      transports: this.relayCache || [],
      displayName: this.store.state.displayName,
      chats: chats.length,
      messages: chats.reduce((sum, chat) => sum + chat.history.length, 0),
      stats: this.store.state.stats,
      lastThought: this.store.state.lastThought,
      lastError: this.store.state.lastError,
      lastPollAt: this.lastPollAt,
      ownerAddr: this.store.state.ownerAddr,
      ownerFingerprint: this.store.state.ownerFingerprint || null,
      ownerReady: this.owner.ready,
      pairCode: this.store.state.pairCode,
      agents: this.chatAgents.size,
      archivedAgents: [...this.chatAgents.values()].reduce((sum, bridge) => sum + (bridge.archived || 0), 0),
      schedules: this.#schedules().length,
      promptDir: this.prompts.dir,
      kernel: this.binaryInfo || null,
      mood: this.store.state.mood?.text || '',
      memory: {
        keep: this.memory.keep,
        cap: this.memory.cap,
        longest: Object.values(this.store.state.chats).reduce((max, chat) => Math.max(max, String(chat.longMemory || '').length), 0),
      },
      target: `${process.platform}-${process.arch}`,
      autoResume: Boolean(this.config.autoResume),
      desiredRunning: Boolean(this.store.state.desiredRunning),
      retryEveryMinutes: Math.max(1, Number(this.config.retryEveryMinutes) || 30),
      retryMax: Math.max(1, Number(this.config.retryMax) || 8),
      retryAttempts: this.retry?.attempts || 0,
      workspace: this.#agentEnv().cwd,
      session: this.session
        ? {
            cwd: this.#agentEnv().cwd,
            agentPreset: this.session.agentPreset || '',
            provider: this.session.selection?.provider || '',
            model: this.session.selection?.model || '',
            reasoningEffort: this.session.selection?.reasoningEffort || '',
          }
        : null,
    }
  }

  setOwner(address, clear = false) {
    if (!this.running) this.store.load()
    const value = String(address || '').trim().toLowerCase()
    if (clear || !value) {
      this.store.state.ownerAddr = null
      this.store.state.ownerFingerprint = null
      this.store.state.ownerBoundAt = null
      this.store.state.pairCode = String(Math.floor(100000 + Math.random() * 900000))
      this.store.audit('owner.cleared')
    } else {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw new Error(`不是有效的邮箱地址：${value}`)
      this.store.state.ownerAddr = value
      this.store.state.ownerBoundAt = Date.now()
      this.store.state.pairCode = null
      this.store.audit('owner.set', { addr: value })
      // Fill the fingerprint automatically once the core knows this contact.
      this.fingerprintOf(value).then((fp) => {
        if (!fp || String(this.store.state.ownerAddr || '') !== value) return
        this.store.state.ownerFingerprint = fp
        this.store.save()
        this.store.audit('owner.fingerprint', { fingerprint: fp, via: 'auto' })
      }).catch(() => {})
    }
    this.store.save()
    this.pairAttempts.clear()
    this.owner.dispose().catch(() => {})
    return this.status()
  }

  /**
   * Archive every finished Delta Chat session that still shows up under the
   * GUI's 未分组 list. Live agents are skipped, and a session whose work is
   * still running refuses the non-destructive archive and is skipped too.
   */
  /** Where DSH keeps session transcripts (`$DSH_HOME/sessions`). */
  #sessionsRoot() {
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    return path.join(home, 'sessions')
  }

  /** sessionId -> { dir, file, at } for every transcript on disk (60s cache). */
  #sessionIndex() {
    const now = Date.now()
    if (this.sessionIndexCache && now - this.sessionIndexCache.at < 60_000) return this.sessionIndexCache.map
    const map = new Map()
    let roots = []
    try { roots = fs.readdirSync(this.#sessionsRoot(), { withFileTypes: true }) } catch { roots = [] }
    for (const entry of roots) {
      if (!entry.isDirectory()) continue
      const base = path.join(this.#sessionsRoot(), entry.name)
      let dirs = []
      try { dirs = fs.readdirSync(base, { withFileTypes: true }) } catch { continue }
      for (const dir of dirs) {
        if (!dir.isDirectory()) continue
        const full = path.join(base, dir.name)
        let files = []
        try { files = fs.readdirSync(full) } catch { continue }
        const file = files.find((name) => name.endsWith('.jsonl.zstd') || name.endsWith('.jsonl'))
        if (!file) continue
        let at = 0
        try { at = fs.statSync(path.join(full, file)).mtimeMs } catch {}
        map.set(dir.name, { dir: full, file: path.join(full, file), at, root: entry.name })
      }
    }
    this.sessionIndexCache = { at: now, map }
    return map
  }

  /** Grep this chat's memory pages (memory/*.md) for a keyword. */
  #searchMemoryFiles(chatId, query, limit = 6) {
    const q = String(query || '').trim().toLowerCase()
    const dir = path.join(this.#workspaceFor(chatId), 'memory')
    const out = []
    if (!q) return out
    const walk = (where) => {
      let entries = []
      try { entries = fs.readdirSync(where, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        const full = path.join(where, entry.name)
        if (entry.isDirectory()) { walk(full); continue }
        if (!entry.name.endsWith('.md')) continue
        let body = ''
        try { body = fs.readFileSync(full, 'utf8') } catch { continue }
        for (const line of body.split('\n')) {
          if (!line.trim() || line.startsWith('#')) continue
          if (!line.toLowerCase().includes(q)) continue
          out.push({ file: path.relative(dir, full), text: line.replace(/^[-•·~\s]+/, '').slice(0, 240) })
          if (out.length >= limit) return
        }
      }
    }
    walk(dir)
    return out
  }

  /** Texts of one transcript, oldest first. */
  #sessionTexts(sessionId, { limit = 400 } = {}) {
    const hit = this.#sessionIndex().get(String(sessionId))
    if (!hit) return []
    let raw = ''
    try {
      if (hit.file.endsWith('.zstd')) {
        raw = String(execFileSync('zstd', ['-dc', hit.file], { maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }))
      } else {
        raw = fs.readFileSync(hit.file, 'utf8')
      }
    } catch (error) {
      this.store.audit('recall.read_failed', { sessionId: String(sessionId), error: cleanError(error) })
      return []
    }
    const out = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      let event
      try { event = JSON.parse(line) } catch { continue }
      if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
      const parts = Array.isArray(event.data?.content) ? event.data.content : []
      const text = parts.map((part) => (part?.type === 'text' ? String(part.text || '') : '')).join('\n').trim()
      if (!text) continue
      out.push({ role: event.type === 'user/message' ? 'user' : 'assistant', at: Number(event.time) || 0, text })
      if (out.length >= limit) break
    }
    return out
  }

  /** Session dir name DSH derives from a cwd (path with / -> - between --). */
  #rootName(cwd) {
    return `--${String(cwd).replace(/^\/+/, '').split(path.sep).join('-')}--`
  }

  /**
   * Which archived sessions belong to this chat? A chat is its workspace plus
   * its session prefix, so nothing else can ever be reached from here.
   */
  #recallScope(chatId) {
    const chat = this.store.state.chats?.[chatId]
    const workspace = this.#workspaceFor(chatId)
    const key = String(safeAddress(this.#workspaceKeyOf(chat || {}))).toLowerCase()
    const prefix = this.#rootName(workspace)
    return (id, hit) => {
      const root = String(hit?.root || '')
      if (root === prefix || root.startsWith(`${prefix.slice(0, -2)}-`)) return true
      return Boolean(key) && String(id).toLowerCase().includes(`-${key}-`)
    }
  }

  /**
   * Look back into archived sessions. `search` greps transcripts and returns
   * snippets, `open` un-archives one so it shows up in the workspace again,
   * `close` puts it back. Owner-only.
   */
  async recall({ chatId, action = 'search', query = '', sessionId = '', limit = 6 } = {}) {
    if (!this.running) throw new Error('Delta Chat 服务没有在运行')
    const cid = chatId === 'owner' || chatId === null || chatId === undefined ? this.ownerChatId : Number(chatId)
    if (!Number.isFinite(cid) || !this.store.state.chats?.[cid]) throw new Error('这个会话没有对应的聊天记录，不能翻归档')
    const registry = serviceOf(this.ctx, 'workspaceRegistry')
    const index = this.#sessionIndex()
    const mine = this.#recallScope(cid)
    const archived = (registry?.archivedSessionIds || [])
      .filter((id) => String(id).startsWith('delta-chat'))
      .filter((id) => mine(id, index.get(id)))
    const known = archived.filter((id) => index.has(id))

    if (action === 'memory') {
      const hits = this.#searchMemoryFiles(cid, query, limit)
      return {
        ok: true,
        text: hits.length
          ? `在你的记忆文件里找到 ${hits.length} 段：\n${hits.map((hit) => `- ${hit.file}：${hit.text}`).join('\n')}`
          : '记忆文件里没有提到这个。',
        hits,
      }
    }

    if (action === 'list') {
      const rows = known
        .map((id) => ({ id, at: index.get(id).at }))
        .sort((a, b) => b.at - a.at)
        .slice(0, Math.max(1, Math.min(100, Number(limit) || 20)))
      return {
        ok: true,
        text: rows.length
          ? `这个聊天归档了 ${archived.length} 个会话，最近 ${rows.length} 个：\n${rows.map((row) => `- ${row.id}（${new Date(row.at).toLocaleString('zh-CN', { hour12: false })}）`).join('\n')}`
          : '这个聊天还没有归档过的会话。',
        sessions: rows,
      }
    }

    if (action === 'open' || action === 'close') {
      const id = String(sessionId || '').trim()
      if (!id) throw new Error('要指定 sessionId（先用 action=list 看有哪些）')
      if (!index.has(id) && !registry) throw new Error(`找不到会话 ${id}`)
      if (!mine(id, index.get(id))) throw new Error(`会话 ${id} 不属于这个聊天，不能打开`)

      // Only this chat's own transcripts are reachable, owner included.
      if (action === 'open') {
        await registry?.unarchiveSession?.(id)
        this.store.audit('recall.open', { sessionId: id })
        return {
          ok: true,
          text: `已把 ${id} 从归档里取回，文件在 ${index.get(id)?.file || '（未知路径）'}。要看内容直接读这个文件（zstd -dc 解压），看完用 action=close 放回归档。`,
          file: index.get(id)?.file || '',
        }
      }
      await registry?.archiveSession?.(id, { stopActivity: true })
      this.store.audit('recall.close', { sessionId: id })
      return { ok: true, text: `已把 ${id} 放回归档。` }
    }

    const needle = String(query || '').trim()
    if (!needle) throw new Error('搜索要给 query')
    const wanted = Math.max(1, Math.min(20, Number(limit) || 6))
    const ids = known.sort((a, b) => index.get(b).at - index.get(a).at).slice(0, 120)
    const hits = []
    for (const id of ids) {
      if (hits.length >= wanted) break
      const texts = this.#sessionTexts(id)
      const snippets = []
      for (const item of texts) {
        const at = item.text.toLowerCase().indexOf(needle.toLowerCase())
        if (at < 0) continue
        snippets.push(`${item.role === 'user' ? '我' : '大肥鱼'}：…${item.text.slice(Math.max(0, at - 60), at + needle.length + 140)}…`)
        if (snippets.length >= 3) break
      }
      if (snippets.length) hits.push({ id, at: index.get(id).at, snippets })
    }
    this.store.audit('recall.search', { query: needle, sessions: ids.length, hits: hits.length })
    return {
      ok: true,
      text: hits.length
        ? `在归档会话里找到 ${hits.length} 个相关会话：\n${hits.map((hit) => `- ${hit.id}（${new Date(hit.at).toLocaleString('zh-CN', { hour12: false })}）\n${hit.snippets.map((line) => `  ${line}`).join('\n')}`).join('\n')}`
        : `翻过最近 ${ids.length} 个归档会话，没找到「${needle}」。`,
      hits,
    }
  }

  /**
   * Tidy every throwaway session the plugin created into the archive, so the
   * "Ungrouped" list stops filling up. Sessions still serving a live chat are
   * kept; the rest are archived, and a session that refuses because something
   * is still attached gets a second try that stops that activity first.
   */
  async archiveSessions({ force = true } = {}) {
    const registry = serviceOf(this.ctx, 'workspaceRegistry')
    if (!registry?.archiveSession) throw new Error('DSH workspaceRegistry 服务不可用，无法归档会话')
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    const root = path.join(home, 'sessions')
    const live = new Set()
    for (const [chatId, bridge] of this.chatAgents) {
      if (!bridge?.sessionId) continue
      // An agent whose chat no longer exists is a leftover, not "in use".
      if (this.store.state.chats?.[chatId]) live.add(bridge.sessionId)
      else bridge.dispose?.().catch(() => {})
    }
    if (this.owner?.sessionId) live.add(this.owner.sessionId)
    const already = new Set((registry.archivedSessionIds || []).map(String))
    const ids = []
    let dirs = []
    try { dirs = await fs.promises.readdir(root) } catch { dirs = [] }
    for (const dir of dirs) {
      // The session folder encodes its workspace path; anything living in the
      // plugin's own data dir (friend workspaces, prompt dirs) or named
      // delta-chat-* was created by this plugin.
      const ownDir = dir.includes('delta-chat')
      let names = []
      try { names = await fs.promises.readdir(path.join(root, dir)) } catch { continue }
      for (const name of names) {
        if (!ownDir && !name.startsWith('delta-chat-')) continue
        if (already.has(name) || live.has(name)) continue
        ids.push(name)
      }
    }
    let archived = 0
    const failed = []
    for (const id of ids) {
      try {
        await registry.archiveSession(id)
        archived += 1
        continue
      } catch (error) {
        if (!force) {
          failed.push(String(error?.message || error))
          continue
        }
      }
      // Still attached to something: stop that activity and archive anyway.
      try {
        await registry.archiveSession(id, { stopActivity: true })
        archived += 1
      } catch (error) {
        failed.push(String(error?.message || error))
      }
    }
    return { candidates: ids.length, archived, failed: failed.length, live: live.size }
  }

  /**
   * Raw escape hatch: call any Delta Chat core JSON-RPC method the plugin has
   * not wrapped (owner tool `delta_chat_rpc`). Same process, same account.
   */
  async rpcRequest(method, params = [], scope = null) {
    const name = String(method || '').trim()
    if (!/^[a-z][a-z0-9_]*$/i.test(name)) throw new Error('方法名不合法')
    if (!this.running || !this.rpc) throw new Error('Delta Chat 服务没在运行，先 delta_chat_start')
    const args = Array.isArray(params) ? params : []
    if (scope && !scope.owner) {
      const denial = await this.#scopeDenial(scope.chatId, name, args)
      if (denial) {
        this.store.audit('rpc.denied', { chatId: scope.chatId, method: name, reason: denial })
        const error = new Error(denial)
        error.code = 'scope_denied'
        throw error
      }
    }
    this.store.audit('rpc.raw', { method: name, params: JSON.stringify(args).slice(0, 300), scoped: Boolean(scope && !scope.owner) })
    return this.rpc.call(name, args, { timeoutMs: 120_000 })
  }

  /** Everything a friend identity owns: chat ids and addresses. */
  #scopeOf(chatId) {
    const chat = this.store.state.chats?.[String(chatId)]
    if (!chat) return null
    const addr = String(chat.addr || '').toLowerCase()
    const chats = Object.values(this.store.state.chats || {}).filter((item) => item
      && (item.identity && item.identity === chat.identity || String(item.addr || '').toLowerCase() === addr))
    return {
      chat,
      addr,
      chatIds: new Set(chats.map((item) => Number(item.chatId))),
      addrs: new Set(chats.map((item) => String(item.addr || '').toLowerCase()).filter(Boolean)),
    }
  }

  /**
   * A friend may use any core method as long as it only touches their own
   * conversations/contacts; global reads are fine, global writes are not.
   * Returns a human reason when the call is out of scope.
   */
  async #scopeDenial(chatId, method, args) {
    const scope = this.#scopeOf(chatId)
    if (!scope) return '找不到你的会话记录，没法确认这个调用是不是你自己的。'
    if (/^(?:get|list|check|lookup)_[a-z0-9_]+$/i.test(method)) return null
    const accountId = this.store.state.accountId
    const ownChat = (value) => {
      const id = Number(value)
      return Number.isFinite(id) && scope.chatIds.has(id)
    }
    const ownMessages = async (ids) => {
      const list = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(Number.isFinite)
      if (!list.length) return false
      const loaded = await this.rpc.call('get_messages', [accountId, list], { timeoutMs: 20_000 })
      return Object.values(loaded || {}).every((entry) => entry?.kind === 'message' && scope.chatIds.has(Number(entry.chatId)))
    }
    const ownContacts = async (ids) => {
      const wanted = new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter(Number.isFinite))
      if (!wanted.size) return false
      const contacts = await this.rpc.call('get_contacts', [accountId, 0, null], { timeoutMs: 20_000 })
      const mine = new Set((contacts || [])
        .filter((contact) => scope.addrs.has(String(contact.address || '').toLowerCase()))
        .map((contact) => Number(contact.id)))
      for (const id of wanted) if (!mine.has(id)) return false
      return true
    }
    switch (method) {
      case 'send_msg':
      case 'send_sticker':
      case 'accept_chat':
      case 'delete_chat':
      case 'leave_group':
      case 'send_edit':
        return ownChat(args[1]) ? null : '这个操作只能作用于你自己的会话。'
      case 'send_reaction':
      case 'markseen_msgs':
      case 'delete_messages':
      case 'forward_messages':
        return await ownMessages(args[1]) ? null : '这个操作只能作用于你自己会话里的消息。'
      case 'block_contact':
      case 'unblock_contact':
        return await ownContacts(args[1]) ? null : '这个操作只能作用于你自己的联系人。'
      case 'set_config':
      case 'set_stock_strings':
      case 'add_account':
      case 'remove_account':
      case 'create_account':
      case 'stop_io':
      case 'start_io_for_all_accounts':
      case 'delete_all_messages':
      case 'import_vcard':
      case 'set_chat_ephemeral_timer':
      case 'block_contact_by_addr':
        return '这是会影响整个账号的操作，只有主人能做。'
      default:
        return `「${method}」可能会改到别人或全局状态，朋友这边只放开只读查询和自己会话里的发送/已读/删除。`
    }
  }

  /** Contacts the bot knows, with the full address (owner + friends can ask). */
  listFriends() {
    const owner = this.#ownerAddresses()
    return Object.values(this.store.state.chats || {})
      .filter((chat) => chat && chat.addr && !chat.isGroup)
      .map((chat) => {
        const addr = String(chat.addr).toLowerCase()
        const last = Array.isArray(chat.history) && chat.history.length ? chat.history[chat.history.length - 1] : null
        const identity = chat.identity ? this.store.state.identities?.[chat.identity] : null
        return {
          addr: String(chat.addr),
          name: String(chat.name || ''),
          chatId: Number(chat.chatId),
          owner: owner.has(addr),
          fingerprint: String(chat.fingerprint || ''),
          linked: identity?.members?.length ? identity.members.map((m) => String(m)) : null,
          memoryChars: String(chat.longMemory || '').length,
          lastAt: Number(last?.ts) * 1000 || 0,
        }
      })
      .sort((a, b) => b.lastAt - a.lastAt)
  }

  /**
   * Owner recovery: the owner lost an account and keeps using a new key.
   * Wipe the new account's own records, then make it inherit the old one:
   * identity/memory merged, workspace folder renamed, aliases updated, and
   * the owner binding follows the new key.
   */
  moveAccount(rawOld, rawNew) {
    const oldFp = String(rawOld || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase()
    const newFp = String(rawNew || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase()
    if (!/^[0-9A-F]{40}$/.test(oldFp) || !/^[0-9A-F]{40}$/.test(newFp)) {
      return { ok: false, reason: 'bad-fingerprint' }
    }
    if (oldFp === newFp) return { ok: false, reason: 'same' }
    const chats = Object.values(this.store.state.chats || {})
    const oldChat = chats.find((chat) => String(chat?.fingerprint || '').toUpperCase() === oldFp)
    const newChat = chats.find((chat) => String(chat?.fingerprint || '').toUpperCase() === newFp)
    if (!oldChat) return { ok: false, reason: 'unknown-old' }
    if (!newChat) return { ok: false, reason: 'unknown-new' }
    const oldAddr = String(oldChat.addr || '').toLowerCase()
    const newAddr = String(newChat.addr || '').toLowerCase()
    if (!oldAddr || !newAddr) return { ok: false, reason: 'unknown-address' }
    const wasOwner = (this.store.state.ownerFingerprints || []).includes(oldFp)
      || this.#ownerAddresses().has(oldAddr)

    // 1) Drop the new account's own history/memory/workspace; it is about to
    //    receive the old account's records.
    this.deleteFriend(newFp, { via: 'move' })

    // 2) One brain for both addresses, so the old transcript keeps showing up.
    this.#linkIdentities(oldAddr, newAddr)

    // 3) Carry the workspace folder over (it may hold real files).
    const base = path.join(this.store.dataDir, 'users')
    const from = path.join(base, safeAddress(oldFp))
    const to = path.join(base, safeAddress(newFp))
    let workspace = false
    try {
      if (fs.existsSync(from)) {
        fs.rmSync(to, { recursive: true, force: true })
        renameSync(from, to)
        workspace = true
      }
    } catch (error) {
      this.store.audit('move.workspace_failed', { from, to, error: cleanError(error) })
    }

    // 4) The new key inherits the old identity: aliases, links and ownership.
    const links = this.store.state.keyLinks || (this.store.state.keyLinks = {})
    links[newFp] = newAddr
    if (links[oldFp]) delete links[oldFp]
    this.store.state.ownerAddrs = [...new Set([...(this.store.state.ownerAddrs || []), newAddr])]
    if (wasOwner) {
      this.store.state.ownerFingerprint = newFp
      this.store.state.ownerAddr = newAddr
      this.store.state.ownerFingerprints = [
        ...new Set([...(this.store.state.ownerFingerprints || []).filter((fp) => fp !== oldFp), newFp]),
      ]
    }
    this.store.save()
    this.store.audit('move.done', { oldFp, newFp, oldAddr, newAddr, owner: wasOwner, workspace })
    return { ok: true, oldAddr, newAddr, workspace, owner: wasOwner }
  }

  /**
   * Forget one address completely: conversations, memory, identity link,
   * schedules and its workspace folder. The owner is never a valid target.
   */
  deleteFriend(rawAddr, { via = 'command' } = {}) {
    const typed = String(rawAddr || '').trim()
    const compact = typed.replace(/[^0-9a-fA-F]/g, '').toUpperCase()
    const isFingerprint = /^[0-9A-F]{40}$/.test(compact) && !typed.includes('@')
    if (!isFingerprint && (!typed || !typed.includes('@'))) return { ok: false, reason: 'bad-address', addr: typed }
    if (isFingerprint && (this.store.state.ownerFingerprints || []).includes(compact)) {
      this.store.audit('friend.delete_refused', { fingerprint: compact, via, reason: 'owner' })
      return { ok: false, reason: 'owner', addr: compact }
    }
    if (!isFingerprint && this.#ownerAddresses().has(typed.toLowerCase())) {
      this.store.audit('friend.delete_refused', { addr: typed, via, reason: 'owner' })
      return { ok: false, reason: 'owner', addr: typed }
    }
    const addr = isFingerprint ? '' : typed.toLowerCase()
    const chats = Object.values(this.store.state.chats || {}).filter((chat) => {
      if (isFingerprint) return String(chat.fingerprint || '').toUpperCase() === compact
      const key = String(chat.addr || '').toLowerCase()
      return key === addr || (chat.addrs || []).some((item) => String(item).toLowerCase() === addr)
    })
    const members = new Set([addr, ...chats.map((chat) => String(chat.addr || '').toLowerCase())].filter(Boolean))
    const ids = chats.map((chat) => String(chat.chatId))
    let workspace = false
    for (const id of ids) {
      const bridge = this.chatAgents.get(id)
      if (bridge) {
        this.chatAgents.delete(id)
        bridge.dispose().catch(() => {})
      }
      const pending = this.pending.get(id)
      if (pending?.timer) clearTimeout(pending.timer)
      this.pending.delete(id)
      delete this.store.state.chats[id]
    }
    const schedules = this.store.state.schedules
    if (Array.isArray(schedules)) {
      this.store.state.schedules = schedules.filter((job) => !ids.includes(String(job.chatId)))
    }
    const identities = this.store.state.identities || {}
    for (const [recId, rec] of Object.entries(identities)) {
      if (!rec?.members?.some((member) => members.has(String(member).toLowerCase()))) continue
      rec.members = rec.members.filter((member) => !members.has(String(member).toLowerCase()))
      if (rec.members.length <= 1) {
        for (const chat of Object.values(this.store.state.chats || {})) {
          if (chat && chat.identity === recId) chat.identity = ''
        }
        delete identities[recId]
      }
    }
    const target = workspaceFor(this.store.dataDir, isFingerprint ? compact : addr, ids[0] || 0)
    try {
      const root = realRoot(path.join(this.store.dataDir, 'users'))
      if (isInside(root, target)) {
        fs.rmSync(target, { recursive: true, force: true })
        workspace = true
      }
    } catch (error) {
      this.logger?.warn?.(`[delta-chat] delete workspace ${target}: ${error?.message || error}`)
    }
    this.store.state.stats && (this.store.state.stats.incoming = Number(this.store.state.stats.incoming) || 0)
    this.store.save()
    this.store.audit('friend.delete', { addr, via, chats: ids.length, workspace })
    return { ok: true, addr, chats: ids.length, workspace }
  }

  /** Slash command /friends: the full address list, never the owner's secrets. */
  #friendsText() {
    const list = this.listFriends()
    if (!list.length) return '我这边还没有任何好友会话。'
    const lines = [`我知道的好友（${list.length} 个）：`]
    for (const friend of list) {
      const tags = []
      if (friend.owner) tags.push('主人')
      if (friend.linked) tags.push(`同一个人：${friend.linked.join(' / ')}`)
      const fp = friend.fingerprint ? `\n  指纹 ${friend.fingerprint}` : ''
      lines.push(`· ${friend.name || '(没名字)'} <${friend.addr}>${tags.length ? `（${tags.join('，')}）` : ''}${fp}`)
    }
    lines.push('', '主人可以 /delete 指纹（或邮箱）删掉某个好友；自己发 /delete 只会删自己的记录（主人删不掉）。')
    return lines.join('\n')
  }

  /** Two-step confirmation: the same command twice (within 2 min) runs it. */
  #confirmed(chatId, signature) {
    const pending = this.pendingConfirm || (this.pendingConfirm = new Map())
    const hit = pending.get(chatId)
    if (hit && hit.signature === signature && Date.now() - hit.at < 120_000) {
      pending.delete(chatId)
      return true
    }
    pending.set(chatId, { signature, at: Date.now() })
    return false
  }

  /** /prompts <persona|limits> <get|set|reset> [text] - per-user overrides. */
  async #handlePromptsCommand(chatId, sender, isOwner, arg) {
    const raw = String(arg || '').trim()
    const parts = raw.split(/\s+/)
    const typeArg = (parts[0] || '').toLowerCase()
    const opArg = (parts[1] || '').toLowerCase()
    const text = raw.slice((parts[0] || '').length + (parts[1] || '').length).trim()
    const typeMap = { persona: 'persona', 人格: 'persona', 风格: 'persona', limits: 'limits', 限制: 'limits', 硬性限制: 'limits' }
    const opMap = { get: 'get', 获取: 'get', 查看: 'get', set: 'set', 设置: 'set', reset: 'reset', 重置: 'reset', 清除: 'reset' }
    const type = typeMap[typeArg]
    const op = opMap[opArg]
    const help = [
      '/prompts 让你单独改自己这边的提示词（只影响你自己，不碰别人）。',
      '用法：/prompts <type> <operator> <text...>',
      '  type: persona（说话风格/人格）| limits（硬性限制）',
      '  operator: get（看当前生效的）| set（写入）| reset（改回默认）',
      '例子：/prompts persona set 说话简短一点，别绕弯',
      '       /prompts limits get',
      '       /prompts persona reset',
    ].join('\n')
    if (!type || !op) {
      this.store.audit('command.prompts_help', { chatId, sender, arg: raw.slice(0, 80) })
      await this.#sendSimple(chatId, help)
      return true
    }
    const dir = this.#overrideDir(chatId)
    const file = path.join(dir, `${type}.md`)
    const enFile = path.join(dir, `${type}.en.md`)
    if (op === 'get') {
      // Show the text the user actually wrote, not the English cache the model reads.
      const userRaw = this.#readFileText(file)
      const globalRaw = type === 'persona' ? this.prompts.rawStyle() : this.prompts.rawLimits()
      const source = userRaw ? `你的 ${type}.md` : type === 'persona' ? '全局 prompts/persona.md' : '全局 prompts/limits.md'
      const body = userRaw || globalRaw || '（空）'
      const shown = body.slice(0, 3000)
      this.store.audit('command.prompts_get', { chatId, type, source: userRaw ? 'user' : 'global', chars: body.length })
      await this.#sendSimple(chatId, `${type} 当前来源：${source}（原文）\n长度：${body.length} 字${body.length > shown.length ? '，下面只贴前 3000 字' : ''}\n---\n${shown}`)
      return true
    }
    if (op === 'set') {
      if (!text) {
        await this.#sendSimple(chatId, `要写什么？用法：/prompts ${type} set <内容>`)
        return true
      }
      try {
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(file, `${text}\n`, 'utf8')
        try { fs.rmSync(enFile, { force: true }) } catch {}
      } catch (error) {
        this.store.audit('command.prompts_set_failed', { chatId, type, error: cleanError(error) })
        await this.#sendSimple(chatId, `写不进去：${cleanError(error)}`)
        return true
      }
      this.store.audit('command.prompts_set', { chatId, type, chars: text.length, isOwner: Boolean(isOwner) })
      this.#dropPromptAgents(chatId)
      if (/[\u4e00-\u9fff]/.test(text)) this.#translateUserPrompt(dir, type, text).catch(() => {})
      await this.#sendSimple(chatId, `已写入你的 ${type}.md（${text.length} 字），下一句回复起生效。${/[\u4e00-\u9fff]/.test(text) ? '正在后台翻成英文并压缩。' : ''}`)
      return true
    }
    // reset
    let removed = 0
    for (const target of [file, enFile]) {
      try { fs.rmSync(target, { force: true }); removed += 1 } catch {}
    }
    this.store.audit('command.prompts_reset', { chatId, type, removed })
    this.#dropPromptAgents(chatId)
    await this.#sendSimple(chatId, `已清掉你的 ${type} 覆盖，回到全局 prompts/${type}.md。`)
    return true
  }

  /** Forget the agent that caches the old system prompt for this chat. */
  /** Drop every chat agent so the next message rebuilds with the new notes. */
  #dropAllChatAgents() {
    for (const [key, bridge] of this.chatAgents || new Map()) {
      try { bridge?.dispose?.() } catch {}
      this.chatAgents.delete(key)
    }
    try { this.ownerBridge?.dispose?.(); this.ownerBridge = null } catch {}
    try { this.memoryAgent?.dispose?.(); this.memoryAgent = null } catch {}
  }

  #dropPromptAgents(chatId) {
    const key = String(chatId)
    const bridge = this.chatAgents?.get?.(key)
    if (bridge) {
      try { bridge.dispose?.() } catch {}
      this.chatAgents.delete(key)
    }
    try { this.ownerBridge?.dispose?.(); this.ownerBridge = null } catch {}
    try { this.memoryAgent?.dispose?.(); this.memoryAgent = null } catch {}
  }

  /** Translate + compress a user override so the model keeps reading English. */
  async #translateUserPrompt(dir, type, text) {
    const bridge = this.#translatorBridge()
    const result = await bridge.ask(`${TRANSLATE_RULES}\n\n---\n\n${text}`)
    let out = stripMarkdown(String(result?.text || '').trim())
    if (!out || !looksEnglish(out) || out.length < text.length * 0.5) {
      this.store.audit('prompt.user_translate_failed', { type, chars: text.length })
      return
    }
    const compressed = await this.#compressPrompt(bridge, out, `user-${type}`)
    if (compressed && looksEnglish(compressed)) out = compressed
    fs.writeFileSync(path.join(dir, `${type}.en.md`), `<!-- source: user ${type} -->\n${out}\n`, 'utf8')
    this.store.audit('prompt.user_translate', { type, chars: out.length })
    this.#dropPromptAgents(this.lastActiveChatId || 0)
  }

  async #handleMoveCommand(chatId, sender, isOwner, arg) {
    if (!isOwner) {
      await this.#sendSimple(chatId, '只有主人能迁移账号。')
      return
    }
    const typed = String(arg || '').trim()
    const tokens = typed.split(/\s+/).filter(Boolean)
    if (tokens.length === 0) {
      const pending = (this.pendingConfirm || new Map()).get(chatId)
      const move = pending?.move
      if (!move || Date.now() - pending.at > 120_000) {
        await this.#sendSimple(chatId, '没有待确认的迁移。先发 /move <老指纹> <新指纹>。')
        return
      }
      this.pendingConfirm.delete(chatId)
      const result = this.moveAccount(move.oldFp, move.newFp)
      if (result.ok) {
        await this.#sendSimple(chatId, `迁移完成：老账号 ${result.oldAddr} → 新账号 ${result.newAddr}${result.workspace ? '，工作区已搬过去' : ''}${result.owner ? '，主人身份已跟着换成新指纹' : ''}。新账号下一条消息就能看到老记录。`)
      } else {
        await this.#sendSimple(chatId, `迁移失败：${this.#moveReasonText(result.reason)}`)
      }
      return
    }
    if (tokens.length !== 2) {
      await this.#sendSimple(chatId, '用法：/move <老账户指纹> <新账户指纹>，然后不带参数再发一次 /move 确认。')
      return
    }
    const oldFp = tokens[0].replace(/[^0-9a-fA-F]/g, '').toUpperCase()
    const newFp = tokens[1].replace(/[^0-9a-fA-F]/g, '').toUpperCase()
    if (!/^[0-9A-F]{40}$/.test(oldFp) || !/^[0-9A-F]{40}$/.test(newFp)) {
      await this.#sendSimple(chatId, '两个参数都必须是 40 位十六进制指纹。')
      return
    }
    const chats = Object.values(this.store.state.chats || {})
    const oldChat = chats.find((chat) => String(chat?.fingerprint || '').toUpperCase() === oldFp)
    const newChat = chats.find((chat) => String(chat?.fingerprint || '').toUpperCase() === newFp)
    if (!oldChat) {
      await this.#sendSimple(chatId, '没找到老指纹对应的会话——TA 得先给你发过消息。')
      return
    }
    if (!newChat) {
      await this.#sendSimple(chatId, '没找到新指纹对应的会话——用新账号先发一条消息，我再确认这个指纹。')
      return
    }
    const pending = this.pendingConfirm || (this.pendingConfirm = new Map())
    pending.set(chatId, { signature: `move:${oldFp}:${newFp}`, at: Date.now(), move: { oldFp, newFp } })
    await this.#sendSimple(chatId, `准备把「${oldChat.name || oldChat.addr}」的聊天记录、记忆和工作区覆盖到「${newChat.name || newChat.addr}」，并清空后者的旧记录；如果老账号是主人，主人身份也会换成新指纹。\n确认就再发一次 /move（不带参数），120 秒内有效。`)
  }

  #moveReasonText(reason) {
    return {
      'bad-fingerprint': '指纹格式不对（要 40 位十六进制）。',
      same: '老指纹和新指纹是同一个。',
      'unknown-old': '没有老指纹对应的会话。',
      'unknown-new': '没有新指纹对应的会话，先让新账号发条消息。',
      'unknown-address': '会话缺地址，没法迁移。',
    }[reason] || String(reason || '未知原因')
  }

  /** /relay — see, add or remove relays (the addresses this account answers on). */
  async #handleRelayCommand(chatId, sender, isOwner, arg) {
    const line = String(arg || '').trim()
    const list = await this.relayList()
    const describe = () => list.length
      ? list.map((item) => `- ${item.addr}${item.current ? '（当前对外地址）' : ''}`).join('\n')
      : '（还读不到中转站）'
    if (!line || /^(?:list|列表|状态|)$/i.test(line)) {
      await this.#sendSimple(chatId, `现在的中转站：\n${describe()}\n\n加：/relay add nine.testrun.org；改对外地址：/relay set 地址；删：/relay rm nine.testrun.org`)
      return
    }
    const login = /^(?:login|登录|挂载|用账号)\s+(\S+@\S+)\s+(\S.*)$/i.exec(line)
    const add = /^(?:add|添加|加|增加)\s+(.+)$/i.exec(line)
    const remove = /^(?:rm|remove|del|delete|删|删除|移除)\s+(.+)$/i.exec(line)
    const setDefault = /^(?:set|default|设|默认)\s+(\S+@\S+)$/i.exec(line)
    if (!isOwner) {
      this.store.audit('relay.denied', { chatId, sender })
      await this.#sendSimple(chatId, '中转站是账号级别的事，只有主人能改。')
      return
    }
    if (login) {
      try {
        const res = await this.addRelayLogin(login[1], login[2], { via: 'command' })
        await this.#sendSimple(chatId, `挂上了 ${res.addr}，现在一共 ${(res.transports || []).length} 个中转站。`)
      } catch (error) {
        await this.#sendSimple(chatId, `没挂上：${cleanError(error)}`)
      }
      return
    }
    if (add) {
      await this.#sendSimple(chatId, `正在 ${add[1].trim()} 上申请一个地址，可能要几十秒…`)
      try {
        const res = await this.addRelay(add[1].trim(), { via: 'command' })
        await this.#sendSimple(chatId, `加好了，新地址：${res.addr || '（读不到地址）'}\n现在一共 ${(res.transports || []).length} 个中转站。用哪个地址找大肥鱼都能到。`)
      } catch (error) {
        await this.#sendSimple(chatId, `没加成：${cleanError(error)}`)
      }
      return
    }
    if (setDefault) {
      try {
        const addr = await this.setRelayAddress(setDefault[1], { via: 'command' })
        await this.#sendSimple(chatId, `以后新朋友走 ${addr} 这个地址进。`)
      } catch (error) {
        await this.#sendSimple(chatId, `没设成：${cleanError(error)}`)
      }
      return
    }
    if (remove) {
      try {
        const res = await this.removeRelay(remove[1].trim(), { via: 'command' })
        await this.#sendSimple(chatId, `删掉了 ${res.removed}，还剩 ${(res.transports || []).length} 个中转站。`)
      } catch (error) {
        await this.#sendSimple(chatId, `没删成：${cleanError(error)}`)
      }
      return
    }
    await this.#sendSimple(chatId, `看不懂这条中转站命令。\n现在的中转站：\n${describe()}\n\n加：/relay add 域名；挂已有邮箱：/relay login 地址 密码；改对外地址：/relay set 地址；删：/relay rm 域名`)
  }

  async #handleDeleteCommand(chatId, sender, isOwner, arg) {
    const target = String(arg || '').trim()
    const senderAddr = String(sender || '').toLowerCase()
    if (!target) {
      if (isOwner) {
        await this.#sendSimple(chatId, '主人删不掉——这条命令对主人无效。')
        return
      }
      if (!this.#confirmed(chatId, 'delete:self')) {
        await this.#sendSimple(chatId, '这会删掉我们之间的全部聊天记录和记忆。确认就再发一次 /delete，120 秒内有效。')
        return
      }
      const result = this.deleteFriend(senderAddr, { via: 'command-self' })
      await this.#sendSimple(chatId, result.ok
        ? `删完了：我们的聊天记录、记忆和你的工作区都没了（${result.chats} 个会话）。以后就当刚认识。`
        : '没删成：找不到你的地址记录。')
      return
    }
    if (!isOwner) {
      await this.#sendSimple(chatId, '只有主人能指定删谁。你自己要清空的话发 /delete 就行。')
      return
    }
    if (/^(?:all|全部|所有人)$/i.test(target)) {
      if (!this.#confirmed(chatId, 'delete:all')) {
        await this.#sendSimple(chatId, '这会删掉所有非主人好友的记录。确认就再发一次 /delete 全部，120 秒内有效。')
        return
      }
      const victims = this.listFriends().filter((friend) => !friend.owner)
      let done = 0
      for (const friend of victims) {
        if (this.deleteFriend(friend.addr, { via: 'command-all' }).ok) done += 1
      }
      await this.#sendSimple(chatId, `清完了：删掉 ${done} 个好友的记录（主人永远留着）。`)
      return
    }
    if (!this.#confirmed(chatId, `delete:${target.toLowerCase()}`)) {
      await this.#sendSimple(chatId, `这会删掉 ${target} 的全部记录、记忆和工作区。确认就再发一次 /delete ${target}，120 秒内有效。`)
      return
    }
    const result = this.deleteFriend(target, { via: 'command-arg' })
    if (result.ok) {
      await this.#sendSimple(chatId, `删掉了 ${result.addr}：${result.chats} 个会话${result.workspace ? '，工作区文件夹也删了' : ''}。`)
    } else if (result.reason === 'owner') {
      await this.#sendSimple(chatId, '主人删不掉——这条命令对主人无效。')
    } else {
      await this.#sendSimple(chatId, '地址看起来不对，得是完整邮箱或 40 位指纹。')
    }
  }

  /** The only slash commands the bot answers; everything else is plain talk. */
  #helpText() {
    const lines = [
      '大肥鱼只认这几个斜杠命令，其余都直接说人话就行：',
      '',
      '/help —— 看这张命令表',
      '/status —— 看运行状态（和 delta_chat_status 一样）',
      '/sync —— 生成一个六位同步码，发给另一个号',
      '/sync 码 —— 对方亲手回的六位码，确认后两个号算同一个人，记忆互通',
      '/unlink —— 解除同步，各记各的',
      '/friends —— 看我知道哪些好友（完整邮箱）',
      '/relay —— 看/加/删账号的中转站（/relay add 域名、/relay rm 域名，仅主人）',
      '/delete —— 删掉我和你之间的全部记录（要连发两次确认；主人无效）',
      '/delete 指纹 —— 主人专用，删掉某个好友的全部记录（连发两次确认，也接受邮箱）',
      '/move 老指纹 新指纹 —— 主人专用：把老账号的记录/记忆/工作区覆盖到新账号（再发一次 /move 确认）',
      '/prompts <type> <operator> <text...> —— 只改你自己的提示词。type=persona|limits，operator=get|set|reset；例：/prompts persona set 说话短一点',
    ]
    if (!this.store.state.ownerAddr && !this.store.state.ownerFingerprint) lines.push('/pair 码 —— 用机器上显示的绑定码把当前账号绑成主人')
    else lines.push('/unpair —— 解绑主人身份')
    lines.push('', '其他事直接说：跑命令、翻文件、上网查、发图发文件、到点叫你、看那个网页界面。')
    return lines.join('\n')
  }

  /** One-line description of the model/effort/preset/workspace actually in use. */
  modelLine() {
    const env = this.#agentEnv()
    const fallback = serviceOf(this.ctx, 'agentDefaultModel')?.currentSelection?.() || null
    const use = env.selection || fallback || {}
    const source = this.#configSelection() ? '设置页' : this.session?.selection ? '启动会话' : 'DSH 默认'
    const effort = use.reasoningEffort ? `思考 ${use.reasoningEffort}` : '思考 模型默认'
    return `模型：${use.provider || 'DSH 默认'}/${use.model || 'DSH 默认'}（${effort}）· 来源 ${source} · 预设 ${env.preset || 'standard'} · 工作区 ${env.cwd}`
  }

  statusText() {
    const status = this.status()
    const memStats = { short: 0, mid: 0, long: 0 }
    for (const chat of Object.values(this.store.state.chats || {})) {
      const mem = this.memCache.get(String(chat?.chatId ?? '')) || (chat?.mem ? this.#memoryOf(chat) : null)
      if (!mem) continue
      const one = mem.stats()
      memStats.short += one.short
      memStats.mid += one.mid
      memStats.long += one.long
    }
    const longestMemory = Object.values(this.store.state.chats)
      .reduce((max, chat) => Math.max(max, String(chat.longMemory || '').length), 0)
    const lines = [
      `大肥鱼 Delta Chat：${status.running ? '运行中' : '未运行'}`,
      `账号：${status.addr || '尚未创建（启动时自动申请 chatmail 账号）'}`,
      status.transports?.length > 1 ? `中转站：${status.transports.map((item) => item.addr).join('、')}` : '中转站：1 个',
      `昵称：${status.displayName}`,
      `好友会话：${status.chats} 个，共 ${status.messages} 条记录`,
      `已回复 ${status.stats.replies} 次（其中主人任务 ${status.stats.ownerReplies || 0} 次），子智能体联网 ${status.stats.searches} 次，主动搭话 ${status.stats.proactive} 次`,
      `聊天子智能体：${status.agents || 0} 个（按会话创建，服务停止时全部销毁，并把本次运行留下的会话统一归档）`,
      this.modelLine(),
      '会话权限：主人会话=全部 DSH 工具（danger-full-access，命令无条件执行）；朋友会话=各自工作区 + 命令黑名单 + 路径校验（越界/解释器/联网/设备信息一律拦）',
      `内核：${status.kernel ? `${status.kernel.source}（${status.target}）` : `未加载（${status.target}）`}`,
      `记忆：最近 ${this.memory.keep} 条保留原文 + 分层记忆（短期 ${memStats.short} / 中期 ${memStats.mid} / 长期 ${memStats.long}，调用升权、闲置遗忘；单条上限 ${this.memory.cap} 字，当前最长 ${longestMemory} 字；每人一页在工作区 memory/people/，索引见 memory/index.md）`,
      `心情：${moodLine({ chat: this.store.state.chats?.[this.store.state.mood?.chatId] || {} })}`,
      `定时消息：${status.schedules || 0} 条排着`,
      this.config.proactive
        ? `自己的时间：每个会话各有一块表，默认每 ${Math.max(1, Number(this.config.wakeEveryMinutes) || 20)} 分钟醒一次（最快 ${Math.max(1, Number(this.config.wakeMinMinutes) || 1)} 分钟）——可以自己干点事（整理记忆、翻工具、写笔记），也可以搭话，也可以什么都不干；想早点或晚点再回来看，用 delta_chat_wakeup 选 sooner / later（选过之后这个会话就按新节奏走，直到再改）`
        : '主动判断：已关闭',
      status.autoResume
        ? `自动恢复：开启（DSH 重启后按上次状态自动上线；异常关闭立刻重试，退避到每 ${status.retryEveryMinutes} 分钟一次，最多 ${status.retryMax} 次${status.retryAttempts ? `，当前已重试 ${status.retryAttempts} 次` : ''}）`
        : '自动恢复：已关闭',
      `风格提示词：${status.promptDir}/persona.md（可热改）`,
      ...(Object.keys(this.store.state.identities || {}).length
        ? [`身份同步：${Object.keys(this.store.state.identities).length} 组（${Object.values(this.store.state.identities).map((rec) => {
          const chats = Object.values(this.store.state.chats || {}).filter((chat) => chat && chat.identity === rec.id)
          const lines = chats.reduce((sum, chat) => sum + (chat.history?.length || 0), 0)
          return `${rec.members.join(' = ')}，合并 ${lines} 条记录`
        }).join('；')}）`]
        : []),
    ]
    if (status.ownerAddr || status.ownerFingerprint) {
      const extraOwners = [...this.#ownerAddresses()].filter((addr) => addr !== String(status.ownerAddr || '').toLowerCase())
      const fpLine = status.ownerFingerprint ? `指纹 ${status.ownerFingerprint}` : '指纹未绑定'
      const addrLine = status.ownerAddr ? ` · 地址 ${status.ownerAddr}` : ''
      lines.push(`主人：${fpLine}${addrLine}${extraOwners.length ? `（别名：${extraOwners.join('、')}）` : ''}（助理模式${status.ownerReady ? '已就绪' : '待命'}，主人命令无条件执行，可用全部 DSH 工具）`)
    } else {
      lines.push('主人：未绑定（好友只能普通聊天：可自己联网搜索，不能碰系统命令和文件）')
      if (status.pairCode) lines.push(`绑定码：${status.pairCode}（用主人的 Delta Chat 账号发 /pair ${status.pairCode}）`)
      lines.push('也可以直接调用 delta_chat_owner 绑定邮箱地址。')
    }
    if (status.invite) lines.push(`邀请链接：${status.invite}`)
    if (status.lastThought) lines.push(`刚才在想：${status.lastThought}`)
    if (status.lastError) lines.push(`最近错误：${status.lastError}`)
    lines.push(status.running ? '直接把这个链接发给朋友，对方在 Delta Chat 里打开就能加你。' : '发送 delta_chat_start 启动服务。')
    return lines.join('\n')
  }
}
