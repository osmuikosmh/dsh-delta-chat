import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { AdapterSettings } from './settings.js'
import { DeltaRpc } from './rpc.js'
import { createDeltaTools } from './tools.js'
import { createDeltaCommands } from './commands.js'
import { resolveBinary } from './rpc-binary.js'

const sleep = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => {
    clearTimeout(timer)
    resolve()
  }, { once: true })
})

function cleanError(error) {
  return String(error?.message || error || '').replace(/\s+/g, ' ').slice(0, 300)
}

function transportList(value) {
  if (Array.isArray(value)) return value
  if (value && Array.isArray(value.transports)) return value.transports
  return []
}

function accountList(value) {
  if (Array.isArray(value)) return value
  if (value && typeof value === 'object') return Object.values(value)
  return []
}

/**
 * Delta Chat as an Ouk transport.
 *
 * It owns everything about the account (RPC process, chatmail transport,
 * polling, attachments) and knows nothing about persona, memory or subagents:
 * inbound messages become `core.receiveMessage()` events, and the core asks it
 * to `send()` when it has something to say.
 */
export class DeltaChatAdapter {
  constructor({ core, config = {}, dataDir, logger, createRpc = null } = {}) {
    this.core = core
    this.logger = logger
    this.config = config
    this.dataDir = dataDir || path.join(core.root, 'adapters', 'delta-chat')
    this.settings = new AdapterSettings(path.join(this.dataDir, 'settings.json'))
    this.createRpc = createRpc
    this.id = 'delta-chat'
    this.displayName = 'Delta Chat'
    this.capabilities = { files: true, typing: true, readReceipts: true, groups: true, contacts: true, rpc: true, reactions: true }
    this.rpcHelp = [
      'Delta Chat JSON-RPC: every call takes [accountId, ...args]. Examples:',
      '  get_config(accountId, "displayname") - one config key',
      '  set_config(accountId, "displayname", value)',
      '  get_full_chat_by_id(accountId, chatId) - chat type, member ids, name',
      '  get_contacts(accountId, flags) - address book',
      '  send_msg(accountId, chatId, { text, quote: { messageId } })',
      '  misc_send_text_message(accountId, chatId, text)',
      '  misc_send_msg(accountId, chatId, { file, text })',
      '  get_message_files(accountId, messageId), download_full(accountId, messageId)',
      '  markseen_msgs(accountId, [messageId]), delete_messages(accountId, [messageId]), delete_contact(accountId, contactId)',
      '  get_chatlist(accountId) - recent chats; message ids are local to this account',
    ].join('\n')
    this.rpcCall = (method, params) => this.rpc.call(method, params)
    // Reads a friend may do on their own; everything else stays owner-only.
    this.rpcReadOnly = [
      'get_config', 'get_full_chat_by_id', 'get_contacts', 'get_chatlist', 'get_chat',
      'get_message', 'get_message_files', 'get_fresh_msgs', 'get_chat_msgs', 'get_contact',
    ]
    /**
     * What the model should know about this transport, in its own words. The
     * core pastes this into [Transport] and names no product itself.
     */
    /** What the model should know about this transport, in its own words. */
    this.brief = () => [
      '- It is an end-to-end encrypted messenger; each chat has a numeric chat id and each message a numeric id.',
      "- ouk_rpc reaches this transport directly (method + params array). Reads are open to everyone; writes and global call settings are owner-only.",
      '- Files and pictures: the transport stores them and the core copies them into the workspace; never guess an attachment you have not opened.',
    ].join('\n')

    /** Tools this transport contributes (see ./tools.js). */
    this.tools = () => createDeltaTools({ adapter: this })

    /** Slash commands only this transport understands (see ./commands.js). */
    this.commands = () => createDeltaCommands({ adapter: this })

    /** This transport owns its command prefixes; the kernel does not assume a slash. */
    this.commandPrefixes = () => ({ kernel: ['/', '／'], adapter: ['//', '／／'] })

    this.rpc = null
    this.accountId = null
    this.addr = null
    this.invite = null
    this.transportAddrs = new Set()
    this.running = false
    this.lastError = ''
    this.abort = null
    this.pollTimer = null
    this.seen = new Set()
    this.selfContactId = null
    this.online = false
  }

  // ── lifecycle ───────────────────────────────────────────────────────────

  async start() {
    if (this.running) return this
    this.running = true
    this.lastError = ''
    try {
      await fsp.mkdir(path.join(this.dataDir, 'rpc'), { recursive: true })
      // Same inheritance as the core: the mailbox's knobs come from 1.x config.json.
      const home = path.dirname(this.core.root)
      // Optional: only present when the core package sits next to this one.
      const legacy = await import('../../../lib/legacy-settings.js').catch(() => null)
      const seeded = legacy
        ? await legacy.seedSettingsFromLegacy({ home, deltaSettings: this.settings })
          .catch((error) => ({ seeded: false, reason: String(error?.message || error) }))
        : { seeded: false, reason: 'core-package-missing' }
      if (seeded.seeded) {
        this.core.audit('adapter.delta.legacy-settings', seeded)
        this.settings = new AdapterSettings(this.settings.file)
      }
      const avatar = this.settings.get('avatarFile')
      if (avatar) {
        const legacyAvatar = path.join(home, 'delta-chat', avatar)
        const target = path.join(this.dataDir, avatar)
        if (!fs.existsSync(target) && fs.existsSync(legacyAvatar)) {
          await fsp.copyFile(legacyAvatar, target).catch(() => {})
        }
      }
      this.abort = new AbortController()
      if (!this.rpc) {
        this.rpc = this.createRpc
          ? this.createRpc(this)
          : new DeltaRpc(resolveBinary(this.config).path, path.join(this.dataDir, 'rpc'))
        this.rpc.on?.('exit', ({ code, signal } = {}) => this.#onRpcExit(code, signal))
      }
      await this.rpc.start()
      const account = await this.#ensureAccount()
      await this.rpc.call('start_io', [this.accountId], { timeoutMs: 60_000 })
      this.core.audit('adapter.delta.ready', { accountId: this.accountId, addr: this.addr })
      this.#loop()
      return this
    } catch (error) {
      this.lastError = cleanError(error) || '启动失败'
      this.running = false
      this.abort?.abort()
      this.abort = null
      try { await this.rpc?.stop?.() } catch {}
      this.rpc = null
      throw error
    }
  }

  async stop() {
    if (!this.running) return
    this.running = false
    this.lastError = ''
    this.abort?.abort()
    this.abort = null
    try { await this.rpc?.stop?.() } catch {}
    this.core.audit('adapter.delta.stopped', { addr: this.addr })
  }

  // ── delta-chat specific surface (relay, contacts, message ops) ──────────
  // Only this adapter knows how to do these; the core calls them through the
  // adapter object, never through RPC itself.

  /** Relays this account has an address on: [{addr, host, current}]. */
  async relays() {
    const id = Number(this.accountId || 0)
    if (!id) return []
    let list = []
    try { list = transportList(await this.rpc.call('list_transports', [id], { timeoutMs: 20_000 })) } catch { return [] }
    const current = String(this.addr || '').toLowerCase()
    return list
      .map((item) => {
        const addr = String(item?.addr || '').trim()
        return { addr, host: addr.includes('@') ? addr.split('@').pop() : '', current: addr.toLowerCase() === current }
      })
      .filter((item) => item.addr)
  }

  #relayQr(target) {
    const raw = String(target || '').trim().replace(/^dcaccount:/i, '')
    if (!raw) throw new Error('要给出中转站地址，比如 nine.testrun.org')
    let url
    try { url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`) } catch { throw new Error(`看不懂这个中转站地址：${target}`) }
    const base = `${url.origin}${url.pathname.replace(/\/+$/, '')}`
    return { host: url.hostname, qr: `DCACCOUNT:${base}` }
  }

  /** Ask another relay for a second address; the account keeps its first. */
  async relayAdd(target) {
    const { host, qr } = this.#relayQr(target)
    if (!this.accountId) throw new Error('适配器还没启动')
    const before = await this.relays()
    if (before.some((item) => item.host.toLowerCase() === host.toLowerCase())) {
      const existing = before.find((item) => item.host.toLowerCase() === host.toLowerCase())
      throw new Error(`已经在 ${host} 上有地址了：${existing.addr}`)
    }
    await this.rpc.call('add_transport_from_qr', [this.accountId, qr], { timeoutMs: 240_000 })
    const after = await this.relays()
    const added = after.find((item) => item.host.toLowerCase() === host.toLowerCase())
    if (!added) throw new Error(`在 ${host} 上没拿到地址（可能不接受新账号）`)
    this.core.audit('adapter.delta.relay_add', { host, addr: added.addr })
    return added
  }

  /** Which address new friends should write to. */
  async relaySet(address) {
    const addr = String(address || '').trim().toLowerCase()
    if (!addr) throw new Error('要给一个地址')
    const list = await this.relays()
    if (!list.some((item) => item.addr.toLowerCase() === addr)) throw new Error(`这个账号没有 ${addr} 这个地址`)
    await this.rpc.call('batch_set_config', [this.accountId, { configured_addr: addr }], { timeoutMs: 20_000 })
    this.addr = addr
    this.core.audit('adapter.delta.relay_set', { addr })
    return addr
  }

  /** Attach an existing mailbox (address + password) as another relay. */
  async relayLogin(address, password) {
    const addr = String(address || '').trim().toLowerCase()
    const secret = String(password || '')
    if (!addr.includes('@')) throw new Error('要给邮箱地址，比如 someone@chatmail.cc')
    if (!secret) throw new Error('要给邮箱密码')
    if (!this.accountId) throw new Error('适配器还没启动')
    await this.rpc.call('add_or_update_transport', [this.accountId, { addr, password: secret }], { timeoutMs: 240_000 })
    const found = (await this.relays()).find((item) => item.addr.toLowerCase() === addr)
    if (!found) throw new Error(`没接上 ${addr}（密码或服务器可能不对）`)
    this.core.audit('adapter.delta.relay_login', { addr })
    return found
  }

  /** Drop one address; never the last one, an account needs somewhere to live. */
  async relayRemove(target) {
    const wanted = String(target || '').trim().toLowerCase()
    if (!wanted) throw new Error('要给一个地址或中转站域名')
    const list = await this.relays()
    const hit = list.find((item) => item.addr.toLowerCase() === wanted || item.host.toLowerCase() === wanted)
    if (!hit) throw new Error(`没有 ${target} 这个地址`)
    if (list.length <= 1) throw new Error('只剩一个地址了，删了就没法收消息')
    await this.rpc.call('delete_transport', [this.accountId, hit.addr], { timeoutMs: 60_000 })
    this.core.audit('adapter.delta.relay_remove', { addr: hit.addr })
    return hit.addr
  }

  /** Members of a group chat (id, name, address); empty for 1:1 chats. */
  async chatMembers(ref, limit = 50) {
    if (!this.accountId || !ref?.chatId) return []
    let chat = null
    try { chat = await this.rpc.call('get_full_chat_by_id', [this.accountId, Number(ref.chatId)], { timeoutMs: 15_000 }) } catch { return [] }
    const ids = Array.isArray(chat?.memberIds)
      ? chat.memberIds
      : Array.isArray(chat?.contactIds) ? chat.contactIds : []
    const selfId = await this.#selfId().catch(() => null)
    const selfAddr = String(this.addr || '').trim().toLowerCase()
    const out = []
    for (const id of ids.slice(0, limit)) {
      if (selfId !== null && Number(id) === selfId) continue
      const contact = await this.rpc.call('get_contact', [this.accountId, Number(id)], { timeoutMs: 15_000 }).catch(() => null)
      if (!contact) continue
      const address = String(contact.address || '').trim().toLowerCase()
      if (selfId === null && address && (address === selfAddr || this.transportAddrs.has(address))) continue
      out.push({ id: Number(id), name: String(contact.name || contact.displayName || ''), address })
    }
    return out
  }

  /** Tap a reaction onto one message; returns false when the transport has none. */
  async sendReaction(ref, messageId, emoji) {
    if (!this.accountId || !messageId) return false
    await this.rpc.call('send_reaction', [this.accountId, Number(messageId), String(emoji || '')], { timeoutMs: 20_000 })
    this.core.audit('adapter.delta.reaction', { messageId: Number(messageId), emoji: String(emoji || '') })
    return true
  }

  /** Recent chats, normalised: what a model needs to pick one, nothing more. */
  async chatList(limit = 30) {
    if (!this.accountId) return []
    let entries = []
    let items = {}
    try {
      entries = await this.rpc.call('get_chatlist_entries', [this.accountId, 0, null, null], { timeoutMs: 20_000 })
      if (!Array.isArray(entries) || !entries.length) return []
      items = await this.rpc.call('get_chatlist_items_by_entries', [this.accountId, entries], { timeoutMs: 20_000 })
    } catch {
      return []
    }
    const list = Array.isArray(entries)
      ? entries.map((chatId) => items?.[String(chatId)] || items?.[chatId]).filter(Boolean)
      : []
    return list.slice(0, Math.max(1, Number(limit) || 30)).map((chat) => ({
      chatId: String(chat.id ?? ''),
      name: String(chat.name || (chat.isSelfTalk ? 'Saved messages' : '')),
      isGroup: Boolean(chat.isGroup || chat.chatType === 'Group'),
      unread: Number(chat.freshMessageCounter || 0) || 0,
      preview: String(chat.summaryText || chat.summary || '').slice(0, 80),
      selfTalk: Boolean(chat.isSelfTalk),
      deviceTalk: Boolean(chat.isDeviceTalk),
    })).filter((chat) => chat.chatId)
  }

  /** The conversation a tool call belongs to (core maps agent session -> chat). */
  currentConversation(exec) {
    const session = String(exec?.agent?.session?.id || exec?.agent?.id || exec?.session?.id || '')
    return session ? this.core?.conversationForSession?.(session) || null : null
  }

  async contacts({ strict = false } = {}) {
    if (!this.accountId) return []
    let list = []
    try { list = await this.rpc.call('get_contacts', [this.accountId, 0, ''], { timeoutMs: 20_000 }) } catch (error) {
      if (strict) throw error
      return []
    }
    const items = Array.isArray(list) ? list : Array.isArray(list?.contacts) ? list.contacts : []
    return items.map((item) => ({
      id: item?.id ?? null,
      address: String(item?.address || ''),
      name: String(item?.name || item?.displayName || ''),
      displayName: String(item?.displayName || item?.name || ''),
      fingerprint: item?.fingerprint ? String(item.fingerprint) : null,
    })).filter((item) => item.address)
  }

  async deleteUser({ identities = [] } = {}) {
    const addresses = new Set((Array.isArray(identities) ? identities : [])
      .filter((identity) => !identity?.adapterId || identity.adapterId === this.id)
      .map((identity) => String(identity?.address || '').trim().toLowerCase())
      .filter(Boolean))
    if (!this.accountId) return { deleted: 0, missing: addresses.size, error: 'Delta Chat 账号还没有就绪' }
    if (!addresses.size) return { deleted: 0, missing: 0 }
    let contacts = []
    try {
      contacts = await this.contacts({ strict: true })
    } catch (error) {
      return { deleted: 0, missing: addresses.size, error: String(error?.message || error) }
    }
    const targets = contacts.filter((contact) => addresses.has(String(contact.address || '').trim().toLowerCase()))
    const matched = new Set(targets.map((contact) => String(contact.address || '').trim().toLowerCase()))
    let deleted = 0
    for (const contact of targets) {
      if (contact.id === null || contact.id === undefined) continue
      await this.rpc.call('delete_contact', [this.accountId, Number(contact.id)], { timeoutMs: 20_000 })
      deleted += 1
    }
    const missing = [...addresses].filter((address) => !matched.has(address)).length
    this.core.audit('adapter.delta.delete_user', { deleted, missing })
    return { deleted, missing }
  }

  async deleteMessages(_ref, messageIds = []) {
    if (!this.accountId || !messageIds.length) return { deleted: 0 }
    await this.rpc.call('delete_messages', [this.accountId, messageIds.map(Number)], { timeoutMs: 30_000 })
    this.core.audit('adapter.delta.delete', { count: messageIds.length })
    return { deleted: messageIds.length }
  }

  async recallMessages(_ref, messageIds = []) {
    if (!this.accountId || !messageIds.length) return { deleted: 0 }
    await this.rpc.call('delete_messages_for_all', [this.accountId, messageIds.map(Number)], { timeoutMs: 30_000 })
    this.core.audit('adapter.delta.recall', { count: messageIds.length })
    return { deleted: messageIds.length }
  }

  async moveMessages(_ref, messageIds = [], toChatId) {
    if (!this.accountId || !messageIds.length) return { moved: 0 }
    await this.rpc.call('move_messages', [this.accountId, messageIds.map(Number), Number(toChatId)], { timeoutMs: 30_000 })
    this.core.audit('adapter.delta.move', { count: messageIds.length, toChatId })
    return { moved: messageIds.length }
  }

  #onRpcExit(code, signal) {
    if (!this.running) return
    const reason = `rpc exited (${code ?? signal})`
    this.lastError = reason
    this.running = false
    this.core.audit('adapter.delta.rpc_exit', { code, signal })
    // The core must not go down with the transport: mark it down and retry.
    this.core.markAdapterDown?.(this.id, reason)
    setTimeout(() => {
      if (this.abort?.signal?.aborted) return
      this.rpc = null
      this.start().catch((error) => this.logger?.warn?.(`[ouk] delta restart: ${cleanError(error)}`))
    }, 5000).unref?.()
  }

  async #ensureAccount() {
    const accounts = accountList(await this.rpc.call('get_all_accounts', [], { timeoutMs: 20_000 }))
    let id
    if (accounts.length) id = Number(accounts[0].id)
    else {
      id = Number(await this.rpc.call('add_account', [], { timeoutMs: 20_000 }))
      this.core.audit('adapter.delta.account_created', { accountId: id })
    }
    if (!Number.isInteger(id) || id <= 0) throw new Error('Delta Chat 没有返回有效的账号 id')
    this.accountId = id

    let info = null
    try { info = await this.rpc.call('get_account_info', [id], { timeoutMs: 20_000 }) } catch {}
    let transports = []
    try { transports = accountList(await this.rpc.call('list_transports', [id], { timeoutMs: 20_000 })) } catch {}
    if (transports.length === 0 && (!info || info.kind !== 'Configured')) {
      this.logger?.info?.('[ouk/delta] creating chatmail transport (this can take a minute)')
      await this.rpc.call('init_transports', [id, null], { timeoutMs: 240_000 })
      try { transports = accountList(await this.rpc.call('list_transports', [id], { timeoutMs: 20_000 })) } catch {}
    }
    this.transportAddrs = new Set(transports.map((item) => String(item?.addr || '').trim().toLowerCase()).filter(Boolean))

    await this.rpc.call('batch_set_config', [id, {
      displayname: this.core.displayName?.() || this.config.displayName || '大肥鱼',
      selfstatus: this.setting('selfStatus') || '',
    }], { timeoutMs: 20_000 })

    const centralAvatar = path.join(this.core.root, 'avatar.png')
    const avatar = fs.existsSync(centralAvatar)
      ? centralAvatar
      : path.join(this.dataDir, this.setting('avatarFile') || 'avatar.png')
    if (fs.existsSync(avatar)) {
      await this.syncAvatar(avatar).catch((error) => {
        this.core.audit('adapter.delta.avatar_failed', { error: cleanError(error) })
      })
    }

    try { this.invite = await this.rpc.call('get_chat_securejoin_qr_code', [id, null], { timeoutMs: 30_000 }) } catch {}
    let addr = this.#addressOfInvite(this.invite)
    if (!addr) {
      const configured = await this.rpc.call('get_config', [id, 'addr'], { timeoutMs: 15_000 }).catch(() => null)
      if (typeof configured === 'string' && configured) addr = configured
    }
    if (!addr) addr = transports.at(-1)?.addr || null
    if (!addr && info?.addr) addr = info.addr
    if (!addr) throw new Error('Delta Chat 账号已创建，但读不到邮箱地址（transport 未就绪）')
    this.addr = String(addr).toLowerCase()
    this.transportAddrs.add(this.addr)
    this.core.audit('adapter.delta.account_ready', { accountId: id, addr: this.addr })
    return { id, addr: this.addr }
  }

  #addressOfInvite(invite) {
    const text = String(invite || '')
    if (!text) return null
    const match = /(?:^|[?&])a=([^&\s]+)/.exec(text)
    return match ? decodeURIComponent(match[1]) : null
  }

  /** Keep the Delta account's visible name aligned with the kernel setting. */
  async syncDisplayName(name) {
    const displayName = String(name || '').trim()
    if (!displayName || !this.running || !this.accountId) return false
    await this.rpc.call('set_config', [this.accountId, 'displayname', displayName], { timeoutMs: 15_000 })
    this.core.audit?.('adapter.delta.display_name', { displayName })
    return true
  }

  async syncAvatar(file) {
    if (!this.running || !this.accountId) return false
    const source = String(file || '').trim()
    if (!source || !fs.existsSync(source)) return false
    await this.rpc.call('set_config', [this.accountId, 'selfavatar', source], { timeoutMs: 60_000 })
    this.core.audit?.('adapter.delta.avatar_synced', { source })
    return true
  }

  // ── inbound ─────────────────────────────────────────────────────────────

  async #loop() {
    while (this.running) {
      let ids = []
      try {
        ids = await this.rpc.call('get_next_msgs', [this.accountId], { timeoutMs: 120_000 })
      } catch (error) {
        if (!this.running) break
        if (!/timeout/i.test(cleanError(error))) {
          this.core.audit('adapter.delta.poll_error', { error: cleanError(error) })
          await sleep(4000, this.abort?.signal)
        }
        continue
      }
      for (const id of Array.isArray(ids) ? ids : []) {
        if (!this.running) break
        await this.#handle(Number(id)).catch((error) => {
          this.core.audit('adapter.delta.message_error', { messageId: Number(id), error: cleanError(error) })
        })
      }
      await sleep(Math.max(800, this.setting('pollIntervalMs') || 2500), this.abort?.signal)
    }
  }

  async #handle(messageId) {
    if (!Number.isFinite(messageId) || messageId <= 0) return null
    if (this.seen.has(messageId)) return null
    const raw = await this.rpc.call('get_messages', [this.accountId, [messageId]], { timeoutMs: 20_000 })
    const message = Array.isArray(raw) ? raw[0] : raw?.[messageId] ?? raw?.[String(messageId)]
    if (!message) return null
    this.seen.add(messageId)
    if (this.seen.size > 5000) this.seen.delete(this.seen.values().next().value)

    const sender = String(message.sender?.address || '').trim().toLowerCase()
    if (message.isInfo || (sender && (sender === this.addr || this.transportAddrs.has(sender)))) {
      await this.#markSeenRemote(messageId).catch(() => {})
      return null
    }

    const chatId = Number(message.chatId)
    let fullChat = null
    try { fullChat = await this.rpc.call('get_full_chat_by_id', [this.accountId, chatId], { timeoutMs: 15_000 }) } catch {}
    if (fullChat?.isDeviceChat || fullChat?.isSelfTalk) return null
    if (fullChat?.isContactRequest) {
      await this.rpc.call('accept_chat', [this.accountId, chatId], { timeoutMs: 20_000 }).catch(() => {})
      this.core.audit('adapter.delta.chat_accepted', { chatId })
    }

    const isGroup = fullChat?.chatType === 'Group' || (Array.isArray(fullChat?.contactIds) && fullChat.contactIds.length > 1)
    const attachments = await this.#receiveAttachments(messageId, sender, message)
    const text = this.#describe(message, attachments)
    if (!text) return null
    const quote = this.#quoteOf(message)
    const rawMentions = this.#mentionsOf(message)
    const members = isGroup ? await this.chatMembers({ chatId }).catch(() => []) : []
    const memberById = new Map(members.map((member) => [String(member.id), member]))
    const mentions = rawMentions.map((id) => {
      const member = memberById.get(String(id))
      return member ? { id, name: member.name, address: member.address } : { id }
    })
    if (isGroup && quote && !quote.author && quote.authorId !== null && quote.authorId !== undefined) {
      const author = memberById.get(String(quote.authorId))
      if (author) quote.author = author.name
    }
    // Group chatter that is not addressed to the bot still belongs in the
    // kernel: it is context and memory, just not necessarily something to answer.
    const addressed = isGroup ? await this.#addressedToMe(text, message, fullChat, quote, rawMentions) : true

    await this.#markSeenRemote(messageId).catch(() => {})
    this.core.audit('adapter.delta.message_in', { chatId, messageId, isGroup, addressed, chars: text.length })

    return this.core.receiveMessage({
      adapterId: this.id,
      chat: {
        id: String(chatId),
        name: fullChat?.name || (isGroup ? `群 ${chatId}` : message.sender?.displayName || message.sender?.address || `#${chatId}`),
        isGroup,
        address: isGroup ? null : sender,
        members,
      },
      sender: {
        id: message.sender?.id ?? message.fromId ?? null,
        address: sender,
        name: message.sender?.displayName || '',
        // Delta knows the contact key; the core merges people by it, so the
        // same human stays one person even if they write from another address.
        fingerprint: await this.#fingerprintOf(message.sender?.id ?? message.fromId ?? null),
      },
      message: {
        id: messageId,
        text,
        at: Number(message.timestamp) * 1000 || Date.now(),
        attachments,
        quote,
        mentions,
        addressed,
        sticker: String(message.viewType || '').toLowerCase() === 'sticker',
        viewType: message.viewType ? String(message.viewType) : null,
      },
    })
  }

  /**
   * This Delta build only exposes fingerprints as text ("Messages are end-to-end
   * encrypted.\nFingerprints:\n\n小明 (a@b):\nABCD EF01 ..."), so parse the first
   * block — the contact's — and normalise it to 40 hex chars.
   */
  async #fingerprintOf(contactId) {
    if (!contactId) return null
    let text = ''
    try {
      text = await this.rpc.call('get_contact_encryption_info', [this.accountId, Number(contactId)], { timeoutMs: 10_000 })
    } catch {
      return null
    }
    const match = String(text || '').match(/(?:[0-9A-F]{4}[\s:]){7,}[0-9A-F]{4}/i)
    return match ? match[0].replace(/[^0-9a-f]/gi, '').toUpperCase() : null
  }

  #describe(message, attachments) {
    const parts = []
    const text = String(message.text || '').trim()
    const viewType = String(message.viewType || '').toLowerCase()
    if (text) parts.push(text)
    if (viewType === 'sticker') parts.push('[贴纸]')
    if (message.fileName || message.file) parts.push(`[文件] ${message.fileName || message.file || ''}`.trim())
    if (message.isVideo) parts.push('[视频]')
    if (message.isImage && !attachments.length) parts.push('[图片]')
    if (message.isAudio) parts.push('[语音]')
    if (attachments.length) parts.push(`(附件已存: ${attachments.map((item) => item.name).join(', ')})`)
    return parts.join('\n').trim()
  }

  async #addressedToMe(text, message, chat, quote, mentions) {
    if (!chat || chat.chatType !== 'Group') return true
    const selfId = await this.#selfId()
    if (selfId !== null) {
      if (mentions.includes(selfId)) return true
      if (quote?.authorId === selfId) return true
      // a quote of somebody else is not a summons; fall through to the name
    } else if (quote || mentions.length) {
      // cores that do not expose a self contact id cannot tell who was
      // mentioned, and dropping a real summons is worse than one extra reply
      return true
    }
    // Delta Chat has no reliable native @-mention markup in practice, so a
    // message addresses the bot whenever the bot's display name appears in the
    // text (Chinese names have no word boundary; ASCII names need one).
    const names = new Set()
    for (const value of [this.core.displayName?.(), this.config.displayName]) {
      const name = String(value || '').trim()
      if (name) names.add(name)
    }
    for (const name of names) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const pattern = /^[A-Za-z0-9_]+$/.test(name)
        ? `(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`
        : escaped
      if (new RegExp(pattern, 'i').test(text)) return true
    }
    return false
  }

  async #selfId() {
    if (this.selfContactId !== null) return this.selfContactId
    for (const method of ['lookup_contact_id_by_addr', 'lookup_contact_id']) {
      try {
        const id = await this.rpc.call(method, [this.accountId, this.addr], { timeoutMs: 10_000 })
        if (typeof id === 'number') { this.selfContactId = id; return id }
      } catch { /* older cores use the other name */ }
    }
    return null
  }

  #quoteOf(message) {
    const raw = message?.quote
    if (!raw || typeof raw !== 'object') return null
    const text = String(raw.text || '').trim()
    if (!text) return null
    return {
      text: text.slice(0, 400),
      messageId: raw.messageId ?? null,
      authorId: raw.authorId ?? raw.senderId ?? null,
      author: raw.authorDisplayName ? String(raw.authorDisplayName) : '',
    }
  }

  #mentionsOf(message) {
    const raw = message?.mentionedContactIds ?? message?.mentionIds ?? message?.mentions
    return Array.isArray(raw) ? raw.filter((id) => typeof id === 'number') : []
  }

  async #receiveAttachments(messageId, address, message = null) {
    // The core lands attachments into the sender's workspace; here we only
    // download to a temp dir inside the adapter's own data directory.
    const dir = path.join(this.dataDir, 'inbox')
    await fsp.mkdir(dir, { recursive: true })
    if (!message?.fileName && !message?.file) return []
    const landed = []
    const blobs = new Set()
    const rpcDir = path.resolve(this.dataDir, 'rpc')
    let current = message
    try {
      await this.rpc.call('download_full_message', [this.accountId, messageId], { timeoutMs: 120_000 })
      const refreshed = await this.rpc.call('get_message', [this.accountId, messageId], { timeoutMs: 20_000 })
      if (refreshed && typeof refreshed === 'object') current = refreshed
      const source = String(current?.file || '')
      const name = path.basename(String(current?.fileName || (source ? path.basename(source) : '') || `file-${messageId}`))
      const target = path.join(dir, `${messageId}-${name}`)
      if (source && fs.existsSync(source)) await fsp.copyFile(source, target)
      if (fs.existsSync(target)) {
        landed.push({ path: target, name, size: fs.statSync(target).size, removeAfterLand: true })
        const sourcePath = source ? path.resolve(source) : ''
        if (sourcePath && sourcePath.startsWith(rpcDir + path.sep) && path.basename(path.dirname(sourcePath)) === 'dc.db-blobs') {
          blobs.add(sourcePath)
        }
      }
    } catch (error) {
      this.core.audit('adapter.delta.attachment_failed', { messageId, error: cleanError(error) })
    }
    for (const source of blobs) {
      await fsp.unlink(source).catch(() => {})
      this.core.audit('adapter.delta.blob_removed', { messageId, name: path.basename(source) })
    }
    if (address) this.core.audit('adapter.delta.attachments', { messageId, count: landed.length })
    return landed
  }

  async #markSeenRemote(messageId) {
    await this.rpc.call('markseen_msgs', [this.accountId, [messageId]], { timeoutMs: 15_000 })
  }

  // ── outbound ────────────────────────────────────────────────────────────

  async send(ref, { text, replyTo = null } = {}) {
    const payload = replyTo
      ? { text: String(text), quote: { messageId: Number(replyTo) } }
      : { text: String(text) }
    let messageId = null
    if (payload.quote) {
      messageId = await this.rpc.call('send_msg', [this.accountId, Number(ref.chatId), payload], { timeoutMs: 60_000 })
    } else {
      messageId = await this.rpc.call('misc_send_text_message', [this.accountId, Number(ref.chatId), payload.text], { timeoutMs: 60_000 })
    }
    return { messageId: messageId ?? null }
  }

  /** A knob from settings.json, falling back to the plugin config. */
  setting(key) {
    return this.settings.get(key)
  }

  async sendFile(ref, { path: file, caption = '' } = {}) {
    const messageId = await this.rpc.call('misc_send_msg', [this.accountId, Number(ref.chatId), {
      file: String(file),
      text: String(caption || ''),
    }], { timeoutMs: 180_000 })
    return { messageId: messageId ?? null }
  }

  async typing(ref, on = true) {
    await this.rpc.call('send_chat_typing', [this.accountId, Number(ref.chatId)], { timeoutMs: 10_000 }).catch(() => {})
  }

  async markRead(ref, messageIds = []) {
    const ids = messageIds.map(Number).filter((id) => Number.isFinite(id) && id > 0)
    if (!ids.length) return
    await this.rpc.call('markseen_msgs', [this.accountId, ids], { timeoutMs: 15_000 })
  }

  // ── chats ───────────────────────────────────────────────────────────────

  async describeChat(ref) {
    const chat = await this.rpc.call('get_full_chat_by_id', [this.accountId, Number(ref.chatId)], { timeoutMs: 15_000 })
    return {
      chatId: String(ref.chatId),
      name: chat?.name || '',
      isGroup: Boolean(chat?.isGroup || chat?.chatType === 'Group'),
    }
  }
}

/**
 * One line per contact, grouped: the owner needs "who can I write to", not a
 * raw JSON dump.
 */
export function describeContacts(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.contacts) ? raw.contacts : []
  const lines = list
    .map((item) => {
      const name = String(item?.name || item?.displayName || '').trim()
      const addr = String(item?.address || item?.addr || '').trim()
      if (!addr && !name) return ''
      return `${item?.id ?? '?'}\t${name || '(no name)'}\t${addr || '(no address)'}`
    })
    .filter(Boolean)
  return lines.length ? `${lines.length} contacts\nid\tname\taddress\n${lines.join('\n')}` : 'no contacts yet'
}
