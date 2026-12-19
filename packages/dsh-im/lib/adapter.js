const MEMBER_TTL = 5 * 60_000
const MISSING_MEMBER_TTL = 60_000

function cleanError(error) {
  return String(error?.message || error || '').replace(/\s+/g, ' ').slice(0, 300)
}

function selfIdOf(event) {
  const id = event?.bot?.selfId
  return id === undefined || id === null || id === '' ? null : String(id)
}

function isSelfUser(user, selfId) {
  return selfId !== null && String(user?.id ?? '') === selfId
}

function mentionUsers(event) {
  const users = Array.isArray(event?.message?.mentions?.users) ? event.message.mentions.users : []
  const selfId = selfIdOf(event)
  return users.filter((user) => user && user.id !== undefined && user.id !== null && !isSelfUser(user, selfId))
}

function memberOf(user) {
  const id = user?.id === undefined || user?.id === null ? '' : String(user.id)
  return { id, address: id, name: String(user?.name || id) }
}

function commandText(command) {
  if (!command || typeof command.name !== 'string' || !command.name) return null
  return `/${command.name}${String(command.rawInput ?? '')}`
}

/** Translate one DSH IM message event into the shape `core.receiveMessage` accepts. */
export function toOukEvent(event, members = []) {
  const message = event?.message || {}
  const chat = message.chat || {}
  const ref = chat.ref || {}
  const sender = message.sender || {}
  const isGroup = ref.type !== 'direct'
  const users = mentionUsers(event)
  const text = commandText(message.command) ?? String(message.text ?? '')
  const quote = message.quote && typeof message.quote === 'object'
    ? {
      text: String(message.quote.text || ''),
      messageId: message.quote.key ?? null,
      authorId: message.quote.sender?.id ?? null,
      author: String(message.quote.sender?.name || ''),
    }
    : null
  const chatName = String(ref.name || ref.id || (isGroup ? 'DSH IM group' : sender.name || sender.id || 'DSH IM'))

  return {
    adapterId: 'dsh-im',
    chat: {
      id: String(chat.key ?? ''),
      name: chatName,
      isGroup,
      address: null,
      members: isGroup ? members : [],
    },
    sender: {
      id: sender.id ?? null,
      address: String(sender.id ?? ''),
      name: String(sender.name || sender.id || ''),
    },
    message: {
      id: message.key ?? null,
      text,
      at: Number(message.time) || Date.now(),
      attachments: [],
      quote,
      quotedId: message.quote?.key ?? null,
      mentions: users.map((user) => ({
        id: user.id ?? null,
        address: String(user.id ?? ''),
        name: String(user.name || user.id || ''),
      })),
      addressed: Boolean(message.addressed ?? ref.type === 'direct'),
    },
  }
}

/**
 * DSH IM as an Ouk transport: DSH IM carries the platform side (QQ and other
 * connected platforms), while Ouk remains the owner of people and memory.
 */
export class DshImAdapter {
  constructor({ core, ctx, config = {}, logger } = {}) {
    this.core = core
    this.ctx = ctx
    this.config = config
    this.logger = logger
    this.id = 'dsh-im'
    this.displayName = 'DSH IM'
    this.capabilities = { files: false, typing: false, readReceipts: false, groups: true, contacts: false, rpc: false, reactions: false }
    this.brief = () => [
      '- Messages arrive through DSH IM bots and channels (for example QQ or Lark). Each chat has a stable chat key.',
      '- Group chats carry whether you were addressed directly; unaddressed messages are still delivered as context.',
      '- Only text messages are carried by this bridge. File attachments, typing indicators, read receipts and RPC are unavailable.',
      '- Your replies are sent back through the same DSH IM chat.',
    ].join('\n')
    this.commandPrefixes = () => ({ kernel: ['/', '／', '!', '！'], adapter: [] })
    this.addr = ''
    this.running = false
    this.unsubscribe = null
    this.serviceUnsubscribe = null
    this.serviceSeen = false
    this.memberCache = new Map()
  }

  #im() {
    try {
      return this.ctx?.get?.('im') || null
    } catch {
      return null
    }
  }

  async start({ core } = {}) {
    if (core) this.core = core
    if (this.running) return this
    if (!this.ctx || typeof this.ctx.on !== 'function') throw new Error('DSH IM 适配器需要 DSH 上下文')
    this.unsubscribe = this.ctx.on('im/message', (event, next) => this.#onMessage(event, next), { prepend: true })
    this.serviceUnsubscribe = this.ctx.on('internal/service', (service, value) => {
      if (service !== 'im') return
      if (value) this.noteService(value)
      else this.noteServiceLost()
    })
    this.running = true
    this.serviceSeen = Boolean(this.#im())
    this.addr = this.serviceSeen ? 'DSH IM' : '等待 DSH IM 服务'
    this.core.audit('adapter.dsh_im.ready', { service: this.serviceSeen, addr: this.addr })
    return this
  }

  noteService() {
    if (!this.running || this.serviceSeen || !this.#im()) return false
    this.serviceSeen = true
    this.addr = 'DSH IM'
    this.core.audit('adapter.dsh_im.ready', { service: true })
    this.core.emitChange?.('adapter', { adapterId: this.id, state: 'up', addr: this.addr })
    return true
  }

  noteServiceLost() {
    if (!this.running || !this.serviceSeen) return false
    this.serviceSeen = false
    this.addr = '等待 DSH IM 服务'
    this.core.audit('adapter.dsh_im.ready', { service: false, addr: this.addr })
    this.core.emitChange?.('adapter', { adapterId: this.id, state: 'up', addr: this.addr })
    return true
  }

  async stop() {
    if (!this.running) return
    this.running = false
    const off = this.unsubscribe
    const serviceOff = this.serviceUnsubscribe
    this.unsubscribe = null
    this.serviceUnsubscribe = null
    try { await off?.() } catch {}
    try { await serviceOff?.() } catch {}
    this.memberCache.clear()
    this.core.audit('adapter.dsh_im.stopped', {})
  }

  #next(next) {
    return typeof next === 'function' ? next() : { kind: 'ignored', reason: 'dsh-im' }
  }

  #accepts(event) {
    const message = event?.message
    if (!message) return false
    if (message.via === 'self' || message.sender?.self) return false
    const selfId = selfIdOf(event)
    if (selfId !== null && String(message.sender?.id ?? '') === selfId) return false
    if (event.source?.dispatch) return false
    return Boolean(commandText(message.command) ?? String(message.text ?? '').trim())
  }

  async #members(event) {
    const chat = event.message?.chat || {}
    if (chat.ref?.type === 'direct') return []
    const chatId = String(chat.key ?? '')
    const now = Date.now()
    const cached = this.memberCache.get(chatId)
    if (cached && cached.until > now) return cached.members
    const fallback = mentionUsers(event).map(memberOf)
    const im = this.#im()
    if (!im || typeof im.members !== 'function') return fallback
    try {
      const page = await im.members(chatId, undefined, 200)
      const raw = Array.isArray(page?.data) ? page.data : Array.isArray(page) ? page : []
      const selfId = selfIdOf(event)
      const members = raw
        .filter((user) => user && !isSelfUser(user, selfId))
        .map(memberOf)
      const result = members.length ? members : fallback
      this.memberCache.set(chatId, { members: result, until: now + (members.length ? MEMBER_TTL : MISSING_MEMBER_TTL) })
      return result
    } catch (error) {
      this.core.audit('adapter.dsh_im.members_failed', { chatId, error: cleanError(error) })
      this.memberCache.set(chatId, { members: fallback, until: now + MISSING_MEMBER_TTL })
      return fallback
    }
  }

  async #onMessage(event, next) {
    if (!this.running || !this.#accepts(event)) return this.#next(next)
    this.noteService()
    try {
      const members = await this.#members(event)
      this.core.receiveMessage(toOukEvent(event, members))
    } catch (error) {
      this.core.audit('adapter.dsh_im.in_failed', {
        chatId: event.message?.chat?.key || null,
        messageId: event.message?.key || null,
        error: cleanError(error),
      })
      throw error
    }
    return { kind: 'handled', by: 'dsh-im' }
  }

  async send({ chatId } = {}, { text = '', replyTo = null } = {}) {
    const im = this.#im()
    if (!im || typeof im.send !== 'function') throw new Error('DSH IM 服务不可用')
    const content = String(text ?? '')
    const result = replyTo
      ? await im.send(chatId, content, { quote: replyTo })
      : await im.send(chatId, content)
    if (!result) throw new Error('DSH IM 没有返回发送结果')
    if (result.dropped || result.status === 'failed') {
      throw new Error(cleanError(result.error) || 'DSH IM 发送失败')
    }
    if (result.status === 'uncertain' || result.status === 'partial') {
      this.core.audit('adapter.dsh_im.send_unsettled', { chatId, status: result.status })
    }
    const messageId = result.message?.key ?? result.handle?.parts?.[0]?.id ?? null
    return { messageId }
  }
}
