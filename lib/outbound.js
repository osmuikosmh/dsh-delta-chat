import fsp from 'node:fs/promises'
import path from 'node:path'
import { appendOutgoing } from './history.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Everything the bot says goes through here, so no transport needs to know
 * whether a line is a reply, a scheduled message or a free-moment nudge.
 */
export class Outbound {
  constructor(core, { logger, retries = 1, retryDelayMs = 400 } = {}) {
    this.core = core
    this.logger = logger
    this.retries = Math.max(0, Number(retries) || 0)
    this.retryDelayMs = retryDelayMs
  }

  #adapter(conversation) {
    const record = this.core.adapters.get(conversation.adapterId)
    if (!record) throw new Error(`适配器 ${conversation.adapterId} 未安装`)
    if (record.state !== 'up') throw new Error(`适配器 ${conversation.adapterId} 不可用（${record.state}）`)
    return record
  }

  async #withRetry(conversation, run, what) {
    let lastError
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      try {
        return await run()
      } catch (error) {
        lastError = error
        this.core.audit('out.retry', { adapterId: conversation.adapterId, chatId: conversation.chatId, what, attempt, error: String(error?.message || error) })
        if (attempt < this.retries) await sleep(this.retryDelayMs)
      }
    }
    this.core.audit('out.failed', { adapterId: conversation.adapterId, chatId: conversation.chatId, what, error: String(lastError?.message || lastError) })
    throw lastError
  }

  /** One line, no splitting: commands answer with exactly one message. */
  async sayText(conversation, text, options = {}) {
    return this.say(conversation, [String(text ?? '')], options)
  }

  async typing(conversation, on = true) {
    const record = this.core.adapters.get(conversation.adapterId)
    if (!record?.capabilities.typing) return false
    try {
      await record.adapter.typing({ chatId: conversation.chatId }, Boolean(on))
      return true
    } catch {
      return false
    }
  }

  async read(conversation, messageIds = []) {
    const record = this.core.adapters.get(conversation.adapterId)
    if (!record?.capabilities.readReceipts || !messageIds.length) return false
    try {
      await record.adapter.markRead({ chatId: conversation.chatId }, messageIds)
      return true
    } catch {
      return false
    }
  }

  /**
   * Send one or more lines. Each line is its own transport message (the bot
   * speaks in short bursts), and each one is remembered so the transport's
   * echo of it is not mistaken for an incoming message.
   */
  async say(conversation, texts, { replyTo = null, remember = true } = {}) {
    const list = (Array.isArray(texts) ? texts : [texts]).map((text) => String(text ?? '')).filter((text) => text.length > 0)
    const sent = []
    if (!list.length) return sent
    // The master switch may be flipped mid-turn: stop sending, keep the data.
    if (this.core.enabled === false) {
      this.core.audit('out.blocked', { chatId: conversation.chatId, reason: 'core-disabled' })
      return sent
    }
    this.#adapter(conversation)
    for (const text of list) {
      const result = await this.#withRetry(conversation, () => this.core.adapters.get(conversation.adapterId).adapter.send(
        { chatId: conversation.chatId },
        { text, replyTo },
      ), 'say')
      const messageId = result?.messageId ?? null
      if (messageId !== null) this.core.registerSentId(conversation.adapterId, conversation.chatId, messageId)
      // Housekeeping replies (command output) are not conversation: keeping
      // them would feed help text back into memory and the transcript.
      if (remember) appendOutgoing(conversation, text, messageId)
      conversation.lastReplyAt = Date.now()
      conversation.lastProactiveAt = conversation.lastProactiveAt || 0
      this.core.audit('out.sent', { adapterId: conversation.adapterId, chatId: conversation.chatId, messageId, chars: text.length })
      sent.push({ text, messageId })
    }
    await this.core.save()
    return sent
  }

  async file(conversation, { path, caption = '' } = {}) {
    const record = this.#adapter(conversation)
    if (!record.capabilities.files) throw new Error(`适配器 ${conversation.adapterId} 不支持发文件`)
    const result = await this.#withRetry(conversation, () => record.adapter.sendFile({ chatId: conversation.chatId }, { path, caption }), 'file')
    if (result?.messageId !== undefined) this.core.registerSentId(conversation.adapterId, conversation.chatId, result.messageId)
    conversation.lastReplyAt = Date.now()
    this.core.audit('out.file', { adapterId: conversation.adapterId, chatId: conversation.chatId, path, messageId: result?.messageId ?? null })
    await this.core.save()
    return result
  }

  async sendWorkspaceFiles(conversation, files, { personId = conversation.personId } = {}) {
    const list = Array.isArray(files) ? files : []
    if (!list.length || !personId) return 0
    const workspace = path.join(this.core.personDir(personId), 'workspace')
    const root = await fsp.realpath(workspace).catch(() => '')
    if (!root) return 0
    let sent = 0
    for (const file of list) {
      const raw = String(file?.path || '').trim()
      if (!raw) continue
      try {
        const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw)
        const real = await fsp.realpath(candidate)
        if (real !== root && !real.startsWith(root + path.sep)) {
          this.core.audit('reply.file_rejected', { chatId: conversation.chatId, path: raw, reason: 'outside-workspace' })
          continue
        }
        const stat = await fsp.stat(real)
        if (!stat.isFile() || stat.size > 50 * 1024 * 1024) {
          this.core.audit('reply.file_rejected', { chatId: conversation.chatId, path: raw, reason: stat.isFile() ? 'too-large' : 'not-file' })
          continue
        }
        await this.file(conversation, { path: real, caption: String(file?.caption || '').trim().slice(0, 200) })
        sent += 1
      } catch (error) {
        this.core.audit('reply.file_failed', { chatId: conversation.chatId, path: raw, error: String(error?.message || error) })
      }
    }
    return sent
  }
}
