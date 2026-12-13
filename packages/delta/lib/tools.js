import fs from 'node:fs/promises'
import path from 'node:path'

import { describeContacts } from './adapter.js'

const OUTPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'text'],
  properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
}

const render = (_args, value) => [{ type: 'text', text: String(value?.text || (value?.ok ? '完成' : '失败')) }]

const MAX_FILE_BYTES = 50 * 1024 * 1024

/**
 * Tools this adapter owns.
 *
 * They exist here, not in the core, because none of it is transport-neutral:
 * relays, a Delta RPC namespace, a contact list with Delta ids. The core only
 * mounts them (owner gate inclusive) via `adapter.tools()`.
 */
export function createDeltaTools({ adapter }) {
  const call = (method, params, timeoutMs = 30_000) => adapter.rpc.call(method, params, { timeoutMs })

  const relay = {
    name: 'ouk_relay',
    description:
      'Manage the addresses (relays) this account answers on: action=list shows them, add requests a new address on a chatmail host, set chooses which one new friends write to, login attaches an existing mailbox, remove deletes one. Owner only; adding takes tens of seconds.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'set', 'remove', 'login'] },
        target: { type: 'string', description: 'Relay host or address (add/remove: host or address; set: address; login: address)' },
        password: { type: 'string', description: 'Password for login (existing mailbox)' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT, render },
    async execute(args = {}) {
      const action = String(args.action || '')
      try {
        if (action === 'list') {
          const list = await adapter.relays()
          return { ok: true, text: list.length ? list.map((item) => `${item.current ? '●' : '○'} ${item.addr}`).join('\n') : '还没有地址' }
        }
        if (action === 'add') {
          const added = await adapter.relayAdd(args.target)
          return { ok: true, text: `拿到新地址：${added.addr}（${added.host}）` }
        }
        if (action === 'set') {
          const addr = await adapter.relaySet(args.target)
          return { ok: true, text: `新朋友以后写到 ${addr}` }
        }
        if (action === 'remove') {
          const removed = await adapter.relayRemove(args.target)
          return { ok: true, text: `删掉了 ${removed}，还剩 ${(await adapter.relays()).length} 个地址` }
        }
        if (action === 'login') {
          const added = await adapter.relayLogin(args.target, args.password)
          return { ok: true, text: `接上已有邮箱：${added.addr}` }
        }
        return { ok: false, text: `不认识的动作 ${action}` }
      } catch (error) {
        return { ok: false, text: String(error?.message || error) }
      }
    },
  }

  const contacts = {
    name: 'ouk_contacts',
    description: 'List the contacts known to this transport (id, name, address, fingerprint).',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT, render },
    async execute() {
      const list = await adapter.contacts()
      return { ok: true, text: describeContacts(list) }
    },
  }

  const sendFile = {
    name: 'ouk_send_file',
    description: 'Send one image or file from this machine into the current chat. Checks the file exists and is under 50MB.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path of the file' },
        caption: { type: 'string', description: 'Optional one-line caption' },
        chatId: { type: 'string', description: 'Target chat id; defaults to this conversation' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT, render },
    async execute(args = {}, exec) {
      const file = String(args.path || '').trim()
      if (!file) return { ok: false, text: '要给一个文件路径' }
      const stat = await fs.stat(file).catch(() => null)
      if (!stat?.isFile()) return { ok: false, text: `没有这个文件：${file}` }
      if (stat.size > MAX_FILE_BYTES) return { ok: false, text: `文件太大（${(stat.size / 1024 / 1024).toFixed(1)}MB，上限 50MB）` }
      const ref = resolveRef(adapter, args, exec)
      if (!ref) return { ok: false, text: '不知道发到哪个对话' }
      await adapter.sendFile(ref, { path: file, caption: String(args.caption || '') })
      return { ok: true, text: `已发送 ${path.basename(file)}` }
    },
  }

  const remove = {
    name: 'ouk_delete',
    description: 'Delete messages in the current chat (own or received). Give the numeric message ids; ids come from the message footer of this conversation.',
    parameters: {
      type: 'object',
      properties: {
        messageIds: { type: 'array', items: { type: 'number' }, description: 'Message ids to delete' },
        chatId: { type: 'string', description: 'Chat id; defaults to this conversation' },
      },
      required: ['messageIds'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT, render },
    async execute(args = {}, exec) {
      const ids = (Array.isArray(args.messageIds) ? args.messageIds : []).map(Number).filter(Number.isFinite)
      if (!ids.length) return { ok: false, text: '没有要删的消息 id' }
      const ref = resolveRef(adapter, args, exec)
      if (!ref) return { ok: false, text: '不知道删哪个对话里的消息' }
      const result = await adapter.deleteMessages(ref, ids)
      return { ok: true, text: `删了 ${result.deleted ?? ids.length} 条` }
    },
  }

  const chatList = {
    name: 'ouk_chatlist',
    description: 'List recent chats on this transport (id, name, group?, unread count, last message preview).',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: OUTPUT, render },
    async execute() {
      const chats = await adapter.chatList()
      if (!chats.length) return { ok: true, text: '还没有对话' }
      const lines = chats.map((chat) => `${chat.chatId}\t${chat.name || '(no name)'}${chat.isGroup ? ' [群]' : ''}${chat.unread ? ` (${chat.unread} 条未读)` : ''}${chat.preview ? ` — ${chat.preview}` : ''}`)
      return { ok: true, text: `${chats.length} 个对话\n${lines.join('\n')}` }
    },
  }

  const members = {
    name: 'ouk_members',
    description: 'List the members of the current group chat (id, name, address). Empty for private chats.',
    parameters: {
      type: 'object',
      properties: { chatId: { type: 'string', description: 'Group chat id; defaults to this conversation' } },
      additionalProperties: false,
    },
    output: { schema: OUTPUT, render },
    async execute(args = {}, exec) {
      const ref = resolveRef(adapter, args, exec)
      if (!ref) return { ok: false, text: '不知道是哪个群' }
      const list = await adapter.chatMembers(ref)
      if (!list.length) return { ok: true, text: '这个对话没有其他成员（私聊）' }
      return { ok: true, text: `${list.length} 个成员\n${list.map((item) => `${item.id}\t${item.name || '(no name)'}\t${item.address}`).join('\n')}` }
    },
  }

  const react = {
    name: 'ouk_react',
    description: 'Put a reaction (emoji) on one message in the current chat.',
    parameters: {
      type: 'object',
      properties: {
        messageId: { type: 'number', description: 'Message id to react to' },
        emoji: { type: 'string', description: 'One emoji, e.g. 👍' },
        chatId: { type: 'string', description: 'Chat id; defaults to this conversation' },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT, render },
    async execute(args = {}, exec) {
      const messageId = Number(args.messageId)
      if (!Number.isFinite(messageId)) return { ok: false, text: '要给消息 id' }
      const emoji = String(args.emoji || '👍').slice(0, 8)
      if (!adapter.capabilities?.reactions) return { ok: false, text: '这个传输不支持表情回应' }
      await adapter.sendReaction({ chatId: String(args.chatId || '') }, messageId, emoji)
      return { ok: true, text: `已在消息 ${messageId} 上回 ${emoji}` }
    },
  }

  return [relay, contacts, sendFile, remove, chatList, members, react]
}

/**
 * Which chat a tool call acts on: the explicit chatId, else the conversation
 * the calling session belongs to (the adapter's own view of it).
 */
function resolveRef(adapter, args, exec) {
  const chatId = String(args.chatId || '').trim()
  if (chatId) return { chatId }
  const conversation = adapter.currentConversation?.(exec)
  if (conversation?.chatId) return { chatId: String(conversation.chatId) }
  return null
}
