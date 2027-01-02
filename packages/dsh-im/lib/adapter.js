import { randomUUID } from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { IMAGE_UPLOAD_TARGET_BYTES, shrinkImage, shouldShrinkImage } from './image-fit.js'
import { hasUnavailableQqCard, qqCardBlock, unavailableCardNote } from './qq-card.js'

const MEMBER_TTL = 5 * 60_000
const MISSING_MEMBER_TTL = 60_000
const GROUP_NAME_TTL = 10 * 60_000
const GROUP_NAME_RETRY_TTL = 60_000
const MAX_INBOUND_MEDIA_BYTES = 50 * 1024 * 1024

function cleanError(error) {
  return String(error?.message || error || '').replace(/\s+/g, ' ').slice(0, 300)
}

const FACE_TAG = /<faceType=(\d+)\b([^>]*)>/gi
const FACE_EXT = /\bext="([^"]*)"/

function decodeFaceTags(text, { hasImage = false } = {}) {
  const source = String(text ?? '')
  if (!source.includes('<faceType=')) return source
  const labelOf = (attrs) => {
    const match = FACE_EXT.exec(String(attrs || ''))
    if (!match) return ''
    try {
      const payload = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'))
      return String(payload?.text || '').trim()
    } catch {
      return ''
    }
  }
  return source.replace(FACE_TAG, (_tag, type, attrs) => {
    const label = labelOf(attrs)
    if (String(type) === '6' && hasImage) return ''
    return label || (String(type) === '6' ? '' : '[表情]')
  }).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function selfIdsOf(event) {
  const bot = event?.bot || {}
  const user = bot.user || {}
  return new Set([
    bot.selfId,
    bot.unionOpenid,
    user.id,
    user.unionOpenid,
    user.union_openid,
  ].filter((value) => value !== undefined && value !== null && value !== '').map(String))
}

function isSelfUser(user, event) {
  const id = String(user?.id ?? '')
  if (!id) return false
  if (selfIdsOf(event).has(id)) return true
  if (user?.isBot !== true) return false
  const names = new Set([
    event?.bot?.user?.name,
    ...(Array.isArray(event?.selfNames) ? event.selfNames : []),
  ].map((name) => String(name || '').trim()).filter(Boolean))
  return names.has(String(user?.name || '').trim())
}

const MEDIA_KINDS = { img: 'image', file: 'file', audio: 'audio', video: 'video' }
const MEDIA_LABELS = { image: '图片', file: '文件', audio: '语音', video: '视频' }
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'])
const AUDIO_EXTENSIONS = new Set(['ogg', 'mp3', 'wav', 'silk', 'amr', 'm4a', 'opus', 'aac', 'flac'])
const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'webm', 'mkv'])
const MIME_BY_EXTENSION = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ogg: 'audio/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  silk: 'audio/silk',
  amr: 'audio/amr',
  m4a: 'audio/mp4',
  opus: 'audio/opus',
  aac: 'audio/aac',
  flac: 'audio/flac',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  pdf: 'application/pdf',
  txt: 'text/plain',
  json: 'application/json',
  zip: 'application/zip',
}
const EXTENSION_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/silk': '.silk',
  'audio/amr': '.amr',
  'audio/mp4': '.m4a',
  'audio/opus': '.opus',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/json': '.json',
  'application/zip': '.zip',
}

/** Media elements of one stored IM message, numbered like DSH IM's labels. */
function mediaNodesOf(message) {
  const nodes = []
  const content = message?.content
  const roots = Array.isArray(content?.children) ? content.children : Array.isArray(content) ? content : []
  const visit = (node) => {
    if (!node || typeof node !== 'object') return
    const kind = MEDIA_KINDS[node.type]
    if (kind) {
      const raw = kind === 'image' ? node.attrs?.alt : node.attrs?.name
      nodes.push({
        kind,
        name: typeof raw === 'string' && raw.trim() ? raw.trim() : '',
        index: nodes.length + 1,
      })
    }
    if (Array.isArray(node.children)) for (const child of node.children) visit(child)
  }
  for (const node of roots) visit(node)
  return nodes
}

function mediaSummary(nodes) {
  return nodes.map((node) => (
    node.kind === 'file' && node.name
      ? `[${MEDIA_LABELS.file} ${node.name}]`
      : `[${MEDIA_LABELS[node.kind]}]`
  )).join(' ')
}

function sniffImageExtension(data) {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return '.png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return '.jpg'
  if (data.length >= 6 && String.fromCharCode(...data.subarray(0, 6)).startsWith('GIF8')) return '.gif'
  if (data.length >= 12 && String.fromCharCode(...data.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...data.subarray(8, 12)) === 'WEBP') return '.webp'
  return ''
}

function extensionForMime(mime) {
  const normalized = String(mime || '').toLowerCase().split(';')[0].trim()
  if (EXTENSION_BY_MIME[normalized]) return EXTENSION_BY_MIME[normalized]
  const subtype = normalized.split('/')[1] || ''
  return /^[a-z0-9]{2,5}$/.test(subtype) ? `.${subtype}` : ''
}

function mediaFileName(node, item, data) {
  const fallback = `${node.kind}-${node.index}`
  let name = path.basename(String(node.name || '').replace(/\\/g, '/'))
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
  if (!name || name === '.' || name === '..') name = fallback
  if (!path.extname(name)) {
    const extension = extensionForMime(item?.mime) || (node.kind === 'image' ? sniffImageExtension(data) : '')
    if (extension) name += extension
  }
  return name.slice(0, 180)
}

function mediaElementFor(name, src, size) {
  const extension = path.extname(String(name || '')).slice(1).toLowerCase()
  if (IMAGE_EXTENSIONS.has(extension)) return { type: 'img', attrs: { src, alt: name }, children: [] }
  if (AUDIO_EXTENSIONS.has(extension)) return { type: 'audio', attrs: { src, name }, children: [] }
  if (VIDEO_EXTENSIONS.has(extension)) return { type: 'video', attrs: { src, name }, children: [] }
  return {
    type: 'file',
    attrs: { src, name, ...(Number.isFinite(size) ? { size } : {}) },
    children: [],
  }
}

function mentionUsers(event) {
  const users = Array.isArray(event?.message?.mentions?.users) ? event.message.mentions.users : []
  return users.filter((user) => user && user.id !== undefined && user.id !== null && !isSelfUser(user, event))
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function replaceMention(text, user, event) {
  const id = String(user?.id ?? '').trim()
  if (!id) return text
  const name = String(user?.name || event?.bot?.user?.name || '').trim()
  return text.replace(new RegExp(`@${escapeRegExp(id)}`, 'gi'), name ? `@${name}` : '')
}

function memberOf(user) {
  const id = user?.id === undefined || user?.id === null ? '' : String(user.id)
  const member = { id, address: id, name: String(user?.name || id) }
  if (user?.isBot === true) member.isBot = true
  if (['owner', 'admin', 'member'].includes(user?.role)) member.role = user.role
  return member
}

function dedupeMembers(members) {
  const byId = new Map()
  for (const member of members) {
    if (!member?.id) continue
    const key = String(member.id)
    const previous = byId.get(key)
    byId.set(key, previous ? { ...previous, ...member } : member)
  }
  return [...byId.values()]
}

function mergeFreshMembers(members, event) {
  const fresh = [event?.message?.sender, ...mentionUsers(event)]
    .filter((user) => user && user.id !== undefined && user.id !== null && !isSelfUser(user, event))
    .map(memberOf)
  return fresh.length ? dedupeMembers([...members, ...fresh]) : members
}

function commandText(command) {
  if (!command || typeof command.name !== 'string' || !command.name) return null
  return `/${command.name}${String(command.rawInput ?? '')}`
}

function platformMessageId(messageId) {
  const value = String(messageId ?? '').trim()
  const separator = value.indexOf('|')
  return separator >= 0 ? value.slice(separator + 1) : value
}

function platformLabel(platform) {
  const raw = String(platform || '').trim().toLowerCase()
  if (!raw) return ''
  if (raw === 'qq') return 'QQ'
  if (raw === 'lark' || raw === 'feishu') return '飞书'
  return raw.toUpperCase()
}

function usableGroupName(value) {
  const name = String(value || '').trim()
  if (!name) return ''
  if (/^(?:qq:[^|]+\|)?group:/i.test(name)) return ''
  return name
}

function qqAddress(chat) {
  const value = String(chat?.ref?.id ?? '')
  const separator = value.indexOf(':')
  const kind = value.slice(0, separator)
  const id = value.slice(separator + 1)
  if ((kind !== 'group' && kind !== 'user') || !id) throw new Error('不是 QQ 群聊或单聊会话')
  return { kind, id }
}

function plainMentionText(text, directory) {
  return String(text).replace(/\[@([^\]\s]+)\]/g, (whole, personId) => {
    const target = directory.get(personId)
    return target ? `@${target.name || personId}` : whole
  })
}

function mentionFragment(text, directory = new Map()) {
  const raw = String(text)
  const targets = directory instanceof Map ? directory : new Map(Object.entries(directory || {}))
  const nodes = []
  let converted = false
  const textNode = (content) => {
    if (!content) return
    const last = nodes[nodes.length - 1]
    if (last?.type === 'text') last.attrs.content += content
    else nodes.push({ type: 'text', attrs: { content }, children: [] })
  }
  let last = 0
  for (const match of raw.matchAll(/\[@([^\]\s]+)\]/g)) {
    const index = match.index ?? 0
    textNode(raw.slice(last, index))
    const target = targets.get(match[1])
    if (target?.id) {
      nodes.push({ type: 'at', attrs: { type: 'user', id: target.id, name: target.name || match[1] }, children: [] })
      converted = true
    } else {
      textNode(match[0])
    }
    last = index + match[0].length
  }
  textNode(raw.slice(last))
  return converted ? nodes : raw
}

function containsMention(content) {
  if (Array.isArray(content)) return content.some((node) => containsMention(node))
  if (!content || typeof content !== 'object') return false
  if (content.type === 'at') return true
  return containsMention(content.children)
}

function memberList(args = {}) {
  const values = []
  if (Array.isArray(args.memberOpenIds)) values.push(...args.memberOpenIds)
  if (Array.isArray(args.members)) values.push(...args.members)
  if (args.memberOpenId) values.push(args.memberOpenId)
  return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))]
}

function chunks(values, size) {
  const result = []
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size))
  return result
}

/** Translate one DSH IM message event into the shape `core.receiveMessage` accepts. */
export function toOukEvent(event, members = [], options = {}) {
  const message = event?.message || {}
  const media = mediaNodesOf(message)
  const chat = message.chat || {}
  const ref = chat.ref || {}
  const sender = message.sender || {}
  const isGroup = ref.type !== 'direct'
  const rawMentions = Array.isArray(message.mentions?.users) ? message.mentions.users : []
  const selfMention = rawMentions.find((user) => user && isSelfUser(user, event)) || null
  const users = mentionUsers(event)
  let text = commandText(message.command) ?? String(message.text ?? '')
  if (selfMention) text = replaceMention(text, selfMention, event)
  text = decodeFaceTags(text, { hasImage: media.some((node) => node.kind === 'image') })
  if (!text.trim() && media.length) text = mediaSummary(media)
  const cards = qqCardBlock(message)
  if (cards) text = text.trim() ? `${text}\n\n${cards}` : cards
  else if (hasUnavailableQqCard(message, text)) text = `${text}\n\n${unavailableCardNote()}`
  const rawQuote = message.quote && typeof message.quote === 'object' ? message.quote : null
  const quoteSender = rawQuote?.sender && typeof rawQuote.sender === 'object' ? rawQuote.sender : null
  const quotedSelf = Boolean(quoteSender && isSelfUser(quoteSender, event))
  const quotedMember = quoteSender
    ? members.find((member) => String(member?.id ?? '') === String(quoteSender.id ?? ''))
    : null
  const quoteAuthor = String(
    quoteSender?.name
    || quotedMember?.name
    || (quotedSelf ? event?.bot?.user?.name : '')
    || '',
  )
  const quote = rawQuote
    ? {
      text: decodeFaceTags(String(rawQuote.text || '')),
      messageId: rawQuote.key ?? null,
      authorId: quoteSender?.id ?? null,
      author: quoteAuthor,
    }
    : null
  const chatName = String(
    options.chatName
    || usableGroupName(ref.name)
    || (isGroup ? '' : (sender.name || sender.id || ref.id || 'DSH IM')),
  )
  const platform = platformLabel(event?.bot?.platform)

  return {
    adapterId: 'dsh-im',
    chat: {
      id: String(chat.key ?? ''),
      name: chatName,
      isGroup,
      platform,
      address: null,
      members: isGroup ? members : [],
    },
    sender: {
      id: sender.id ?? null,
      address: String(sender.id ?? ''),
      name: String(sender.name || sender.id || ''),
      ...(sender.isBot === true ? { isBot: true } : {}),
      ...(['owner', 'admin', 'member'].includes(sender.role) ? { role: sender.role } : {}),
    },
    message: {
      id: message.key ?? null,
      text,
      at: Number(message.time) || Date.now(),
      attachments: Array.isArray(options.attachments) ? options.attachments : [],
      quote,
      quotedId: message.quote?.key ?? null,
      mentions: users.map((user) => ({
        id: user.id ?? null,
        address: String(user.id ?? ''),
        name: String(user.name || user.id || ''),
        ...(user.isBot === true ? { isBot: true } : {}),
        ...(['owner', 'admin', 'member'].includes(user.role) ? { role: user.role } : {}),
      })),
      addressed: Boolean(message.addressed ?? ref.type === 'direct')
        || (isGroup && (Boolean(selfMention) || message.mentions?.self === true || quotedSelf)),
    },
  }
}

/**
 * DSH IM as an Ouk transport: DSH IM carries the platform side (QQ and other
 * connected platforms), while Ouk remains the owner of people and memory.
 */
export class DshImAdapter {
  constructor({ core, ctx, config = {}, logger, imageShrinker = shrinkImage } = {}) {
    this.core = core
    this.ctx = ctx
    this.config = config
    this.logger = logger
    this.imageShrinker = imageShrinker
    this.id = 'dsh-im'
    this.displayName = 'DSH IM'
    this.capabilities = { files: true, mentions: true, typing: false, readReceipts: false, groups: true, contacts: false, rpc: true, reactions: false }
    this.brief = () => [
      '- Messages arrive through DSH IM bots and channels (for example QQ or Lark). The platform of the current chat is named in the conversation header; each chat has a stable chat key.',
      '- Group chats carry whether you were addressed directly (including an @ or a reply quoting your own message); unaddressed messages are still delivered as context.',
      '- Text and media attachments (pictures, files, voice and video when the platform supports sending them) are carried by this bridge; typing indicators, read receipts and contacts are unavailable.',
      '- QQ structured cards appear as [QQ 卡片] followed by <qq-card> XML with the fields the platform provided; if only a placeholder arrived, the card body is unavailable and must not be guessed.',
      '- In group chats, write a real mention as [@<personId>] using the id shown in [Members]; the bridge resolves it to a platform mention. Do not write raw @names or invent ids.',
      '- ouk_rpc reaches this transport directly: status, chat, members, native history and message reads are open to everyone; raw sends are owner-only. Send rich DSH IM elements (including buttons when the platform enables them) as JSON fragments. Message reactions are not available through this transport; use a fitting emoji in your own text or a sticker instead, and never claim you reacted to a message.',
      '- In groups you can recall your own bad messages proactively with ouk_unsend or ouk_message_recall. With permission, ouk_unsend from="others"/"any" or ouk_message_recall messageId can moderate someone else\'s message; if you are a group admin and someone posts clearly inappropriate content, you may recall it without waiting to be asked, but never recall a message from a group admin or the group owner. Use ouk_group_admin for join requests, member mutes and removing members. The bot must have the platform role and capability; the platform enforces the bot\'s role and recall window.',
      '- Your replies are sent back through the same DSH IM chat.',
    ].join('\n')
    this.rpcHelp = [
      'DSH IM bridge RPC. Chat-scoped calls use the current DSH IM chat and need no chat key.',
      '  status() - deployment status: bots, sources, sessions, pending work and recent messages',
      '  chat() - the current chat record',
      '  members(cursor?, limit?) - one page of platform members for this chat (QQ may deny this with 11253); also syncs known people into Ouk',
      '  members_all(limit?) - page through all available members and sync them into Ouk',
      '  read_message(messageId) - read one message by its platform message id',
      '  history(afterSeq?, limit?) - stored native messages after a sequence number (limit 1-200)',
      '  latest() - the latest stored native message in this chat',
      '  send(content, options?) - owner only; send raw content (string or satori JSON fragment) to this chat',
      '  send_to(chatKey, content, options?) - owner only; send raw content to another admitted chat',
      'Send options: quote, thread, operationId, referrer. A button fragment looks like',
      '  {"type":"message","attrs":{},"children":[{"type":"button","attrs":{"type":"link","href":"https://example.com"},"children":[{"type":"text","attrs":{"content":"打开"},"children":[]}]}]}',
      'QQ buttons require markdown and keyboard enabled on the QQ bot; otherwise DSH IM renders them as text and reports it.',
    ].join('\n')
    this.rpcCall = (method, params, context) => this.callRpc(method, params, context)
    // Reads are open to every participant; sends stay owner-only.
    this.rpcReadOnly = ['status', 'chat', 'members', 'members_all', 'read_message', 'history', 'latest']
    this.commandPrefixes = () => ({ kernel: ['/', '／', '!', '！'], adapter: [] })
    this.addr = ''
    this.running = false
    this.unsubscribe = null
    this.serviceUnsubscribe = null
    this.serviceSeen = false
    this.memberCache = new Map()
    this.groupNameCache = new Map()
    this.replyContexts = new Map()
    this.mediaReadQueue = Promise.resolve()
  }

  async callRpc(method, params = [], context = {}) {
    const im = this.#im()
    if (!im) throw new Error('DSH IM 服务不可用')
    const name = String(method || '').trim()
    const args = Array.isArray(params) ? params : []
    const conversation = context?.conversation
    const chat = conversation?.adapterId === this.id ? String(conversation.chatId || '').trim() : ''
    const currentChat = () => {
      if (!chat) throw new Error('当前不在 DSH IM 会话中')
      return chat
    }
    if (name === 'status') {
      if (typeof im.status !== 'function') throw new Error('DSH IM 不提供 status')
      return await im.status()
    }
    if (name === 'chat') {
      if (typeof im.chat !== 'function') throw new Error('DSH IM 不提供 chat')
      return im.chat(currentChat()) || null
    }
    if (name === 'members' || name === 'members_all') {
      if (typeof im.members !== 'function') throw new Error('DSH IM 不提供 members')
      const id = currentChat()
      const fetchMembers = async (cursor, limit) => {
        try {
          return await im.members(id, cursor, limit)
        } catch (error) {
          const message = cleanError(error)
          if (/11253|no permission/i.test(message)) {
            throw new Error(`QQ 群成员列表接口无权限（11253）；该接口目前是 QQ 平台内邀白名单能力，没有公开开关；暂只能用成员发言/被提及的事件记录，或等待平台开通。原始错误：${message}`)
          }
          throw error
        }
      }
      if (name === 'members') {
        const cursor = typeof args[0] === 'string' && args[0] ? args[0] : undefined
        const rawLimit = typeof args[0] === 'number' ? args[0] : args[1]
        const limit = Number.isFinite(Number(rawLimit)) && Number(rawLimit) > 0
          ? Math.min(200, Math.floor(Number(rawLimit)))
          : undefined
        const page = await fetchMembers(cursor, limit)
        this.#syncRpcMembers(id, page?.data)
        return page
      }
      const rawLimit = Number(args[0])
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 200
      const data = []
      let cursor
      let complete = false
      for (let page = 0; page < 20; page += 1) {
        const result = await fetchMembers(cursor, limit)
        const part = Array.isArray(result?.data) ? result.data : []
        data.push(...part)
        this.#syncRpcMembers(id, part)
        cursor = result?.next
        if (!cursor) {
          complete = true
          break
        }
      }
      return { data, complete }
    }
    if (name === 'read_message') {
      if (typeof im.readMessage !== 'function') throw new Error('DSH IM 不提供 read_message')
      const id = String(args[0] ?? '').trim()
      if (!id) throw new Error('read_message 需要消息 id')
      return await im.readMessage(currentChat(), id)
    }
    if (name === 'history' || name === 'latest') {
      const store = im.history || im.store
      if (name === 'latest') {
        if (!store || typeof store.latest !== 'function') throw new Error('DSH IM 不提供消息存储')
        return store.latest(currentChat()) || null
      }
      const afterSeq = Number.isFinite(Number(args[0])) ? Math.max(0, Math.floor(Number(args[0]))) : 0
      const rawLimit = Number(args[1])
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50
      if (!store || typeof store.after !== 'function') throw new Error('DSH IM 不提供消息存储')
      return store.after(currentChat(), afterSeq, limit)
    }
    if (name === 'send' || name === 'send_to') {
      if (typeof im.send !== 'function') throw new Error('DSH IM 不提供发送功能')
      let targetChat = chat
      let content = args[0]
      let options = args[1]
      if (name === 'send_to') {
        targetChat = String(args[0] ?? '').trim()
        content = args[1]
        options = args[2]
        if (!targetChat) throw new Error('send_to 需要会话 key')
      } else {
        targetChat = currentChat()
      }
      if (typeof content !== 'string' && !Array.isArray(content) && (!content || typeof content !== 'object')) {
        throw new Error('send 需要文本或消息内容元素')
      }
      const clean = {}
      if (options && typeof options === 'object' && !Array.isArray(options)) {
        for (const key of ['quote', 'thread', 'operationId', 'referrer']) {
          if (options[key] !== undefined) clean[key] = options[key]
        }
      }
      const result = await im.send(targetChat, content, clean)
      if (!result) throw new Error('DSH IM 没有返回发送结果')
      const report = result.report
      const summary = {
        status: result.status || null,
        messageId: result.message?.key ?? result.handle?.parts?.[0]?.id ?? null,
        error: result.error || null,
      }
      if (result.dropped === true) summary.dropped = true
      if (report) {
        if (typeof report.summary === 'function') summary.report = report.summary('zh')
        if (Array.isArray(report.dropped) && report.dropped.length) summary.droppedItems = report.dropped.length
      }
      if (result.dropped || result.status === 'failed') {
        throw new Error(String(result.error || summary.report || 'DSH IM 发送失败'))
      }
      return summary
    }
    throw new Error(`DSH IM RPC 不认识的方法：${name}`)
  }

  #syncRpcMembers(chatKey, members) {
    if (!Array.isArray(members) || !members.length) return
    try {
      const conversation = this.core?.conversation?.(this.id, chatKey)
      let group = conversation?.personId ? this.core.person?.(conversation.personId) : null
      if (!group || group.kind !== 'group') {
        const record = typeof this.#im()?.chat === 'function' ? this.#im().chat(chatKey) : null
        const ref = record?.ref || {}
        if (ref.type === 'group' || String(ref.id || '').startsWith('group:')) {
          group = this.core.ensureGroup?.({ adapterId: this.id, chatId: chatKey })
        }
      }
      if (!group || group.kind !== 'group' || typeof this.core.syncGroupMembers !== 'function') return
      this.core.syncGroupMembers(group, {
        adapterId: this.id,
        members: members.map((member) => ({
          id: member?.id,
          name: member?.name || member?.id || '',
          address: member?.id,
          isBot: member?.isBot === true,
          ...(['owner', 'admin', 'member'].includes(member?.role) ? { role: member.role } : {}),
        })),
      })
    } catch (error) {
      this.core.audit?.('adapter.dsh_im.rpc_members_failed', { chatId: chatKey, error: cleanError(error) })
    }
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
    void this.#refreshKnownGroupNames()
    return this
  }

  noteService() {
    if (!this.running || this.serviceSeen || !this.#im()) return false
    this.serviceSeen = true
    this.addr = 'DSH IM'
    this.core.audit('adapter.dsh_im.ready', { service: true })
    this.core.emitChange?.('adapter', { adapterId: this.id, state: 'up', addr: this.addr })
    void this.#refreshKnownGroupNames()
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
    this.groupNameCache.clear()
    this.replyContexts.clear()
    this.core.audit('adapter.dsh_im.stopped', {})
  }

  #next(next) {
    return typeof next === 'function' ? next() : { kind: 'ignored', reason: 'dsh-im' }
  }

  #accepts(event) {
    const message = event?.message
    if (!message) return false
    if (message.via === 'self' || message.sender?.self) return false
    if (isSelfUser(message.sender, event)) return false
    if (event.source?.dispatch) return false
    return Boolean(commandText(message.command) ?? String(message.text ?? '').trim()) || mediaNodesOf(message).length > 0
  }

  async #members(event) {
    const chat = event.message?.chat || {}
    if (chat.ref?.type === 'direct') return []
    const chatId = String(chat.key ?? '')
    const fallback = [event.message?.sender, ...mentionUsers(event)]
      .filter((user) => user && user.id !== undefined && user.id !== null && !isSelfUser(user, event))
      .map(memberOf)
    return await this.#loadMembers(chatId, fallback, { event })
  }

  async #loadMembers(chatId, fallback = [], { event = null } = {}) {
    const now = Date.now()
    const cached = this.memberCache.get(chatId)
    const previous = Array.isArray(cached?.members) ? cached.members : []
    if (cached && cached.until > now) {
      const fresh = event ? mergeFreshMembers(cached.members, event) : cached.members
      if (fresh !== cached.members) cached.members = fresh
      return fresh
    }
    const im = this.#im()
    if (!im || typeof im.members !== 'function') {
      const result = dedupeMembers([...previous, ...fallback])
      if (result.length) {
        this.memberCache.set(chatId, { members: result, until: now + MISSING_MEMBER_TTL })
      }
      return result
    }
    try {
      const members = []
      let cursor
      for (let pageNumber = 0; pageNumber < 10; pageNumber += 1) {
        const page = await im.members(chatId, cursor, 200)
        const data = Array.isArray(page?.data) ? page.data : Array.isArray(page) ? page : []
        for (const user of data) {
          if (!user || isSelfUser(user, event)) continue
          members.push(memberOf(user))
        }
        const next = typeof page?.next === 'string' ? page.next : ''
        if (!next || next === cursor) break
        cursor = next
      }
      const fresh = event ? mergeFreshMembers(members, event) : members
      for (const member of fallback) {
        if (member?.id && !fresh.some((item) => item.id === member.id)) fresh.push(member)
      }
      const result = dedupeMembers(fresh)
      const resolved = result.length ? result : fallback
      this.memberCache.set(chatId, { members: resolved, until: now + (result.length ? MEMBER_TTL : MISSING_MEMBER_TTL) })
      return resolved
    } catch (error) {
      this.core.audit('adapter.dsh_im.members_failed', { chatId, error: cleanError(error) })
      const result = dedupeMembers([...previous, ...fallback])
      this.memberCache.set(chatId, { members: result, until: now + MISSING_MEMBER_TTL })
      return result
    }
  }

  #rememberReplyContext(event) {
    const message = event?.message
    const chat = message?.chat || {}
    if (chat.ref?.type === 'direct' || !message?.referrer) return
    const chatId = String(chat.key ?? '')
    if (!chatId) return
    this.replyContexts.set(chatId, {
      referrer: message.referrer,
      platform: String(event?.bot?.platform || ''),
      at: Number(message.referrer?.receivedAt) || Date.now(),
    })
    if (this.replyContexts.size > 500) this.replyContexts.delete(this.replyContexts.keys().next().value)
  }

  #passiveReply(chatId, bot) {
    const context = this.replyContexts.get(String(chatId ?? ''))
    if (!context) return null
    if (String(bot?.platform || context.platform || '') !== 'qq') return null
    const receivedAt = Number(context.referrer?.receivedAt) || context.at
    if (!receivedAt || Date.now() - receivedAt >= 5 * 60_000 - 2_000) return null
    return { referrer: context.referrer }
  }

  #readMedia(media, chatKey, ref) {
    const run = this.mediaReadQueue.then(async () => {
      const limits = media?.config?.media
      const previous = Number(limits?.maxBytes)
      const raised = Number.isFinite(previous) && previous > 0 && previous < MAX_INBOUND_MEDIA_BYTES
      let limitRaised = false
      if (raised) {
        try {
          limits.maxBytes = MAX_INBOUND_MEDIA_BYTES
          limitRaised = Number(limits.maxBytes) >= MAX_INBOUND_MEDIA_BYTES
        } catch {}
        if (limitRaised) {
          try { media.fetcher = undefined } catch {}
        }
      }
      try {
        return await media.readFile(chatKey, ref)
      } finally {
        if (limitRaised) {
          try { limits.maxBytes = previous } catch {}
          try { media.fetcher = undefined } catch {}
        }
      }
    })
    this.mediaReadQueue = run.catch(() => {})
    return run
  }

  async #downloadAttachments(event) {
    const message = event?.message || {}
    const nodes = mediaNodesOf(message)
    if (!nodes.length) return []
    const chatKey = String(message.chat?.key ?? '')
    const seq = Number(message.seq)
    const media = this.#im()?.media
    if (!chatKey || !Number.isFinite(seq) || !media || typeof media.readFile !== 'function') {
      this.core.audit?.('adapter.dsh_im.attachment_skipped', {
        chatId: chatKey || null,
        messageId: message.key || null,
        count: nodes.length,
        reason: !Number.isFinite(seq) ? 'missing-seq' : 'media-unavailable',
      })
      return []
    }
    const dir = path.join(this.core.root || path.join(os.tmpdir(), 'ouk'), 'tmp', 'dsh-im-inbox')
    await fsp.mkdir(dir, { recursive: true })
    const attachments = []
    for (const node of nodes) {
      try {
        const item = await this.#readMedia(media, chatKey, `#${seq}.${node.index}`)
        if (!item || item.skipped || !item.data || !item.data.byteLength) {
          this.core.audit?.('adapter.dsh_im.attachment_skipped', {
            chatId: chatKey,
            messageId: message.key || null,
            index: node.index,
            reason: item?.skipped || 'empty',
          })
          continue
        }
        const bytes = Buffer.from(item.data)
        const name = mediaFileName(node, item, bytes)
        const target = path.join(dir, `${Date.now()}-${seq}-${node.index}-${randomUUID().slice(0, 8)}-${name}`)
        await fsp.writeFile(target, bytes)
        attachments.push({
          path: target,
          name,
          size: bytes.length,
          ...(item.mime ? { mime: String(item.mime) } : {}),
        })
        const cleanup = setTimeout(() => { fsp.rm(target, { force: true }).catch(() => {}) }, 30 * 60_000)
        cleanup.unref?.()
      } catch (error) {
        this.core.audit?.('adapter.dsh_im.attachment_failed', {
          chatId: chatKey,
          messageId: message.key || null,
          index: node.index,
          error: cleanError(error),
        })
      }
    }
    if (attachments.length) {
      this.core.audit?.('adapter.dsh_im.attachments', {
        chatId: chatKey,
        messageId: message.key || null,
        count: attachments.length,
      })
    }
    return attachments
  }

  async #groupName(chatKey, current = '', event = null) {
    const existing = usableGroupName(current)
    if (existing) return existing
    const key = String(chatKey || '').trim()
    if (!key) return ''
    const now = Date.now()
    const cached = this.groupNameCache.get(key)
    if (cached && cached.until > now) return cached.name
    const im = this.#im()
    const bot = im?.bot?.(key)
    const platform = String(event?.bot?.platform || bot?.platform || '').toLowerCase()
    if (platform !== 'qq') return ''
    try {
      if (!bot || bot.platform !== 'qq' || !bot.api || typeof bot.api.request !== 'function') {
        throw new Error('QQ 适配器不提供群信息接口')
      }
      const address = qqAddress(im?.chat?.(key))
      if (address.kind !== 'group') return ''
      const info = await bot.api.request('GET', `/v2/groups/${encodeURIComponent(address.id)}/info`)
      const name = usableGroupName(info?.group_name)
      if (!name) throw new Error('QQ 群信息没有群名称')
      this.groupNameCache.set(key, { name, until: now + GROUP_NAME_TTL })
      return name
    } catch (error) {
      this.core.audit?.('adapter.dsh_im.group_name_failed', { chatId: key, error: cleanError(error) })
      this.groupNameCache.set(key, { name: '', until: now + GROUP_NAME_RETRY_TTL })
      return ''
    }
  }

  async #refreshKnownGroupNames() {
    if (!this.running || !this.core?.state) return
    const conversations = Object.values(this.core.state.conversations || {})
      .filter((conversation) => conversation?.adapterId === this.id && conversation.isGroup)
    for (const conversation of conversations) {
      if (!this.running) return
      const name = await this.#groupName(conversation.chatId, conversation.name)
      if (!name) continue
      this.core.ensureConversation?.({
        adapterId: this.id,
        chatId: conversation.chatId,
        name,
        isGroup: true,
        platform: conversation.platform,
        address: conversation.address,
        personId: conversation.personId,
      })
    }
  }

  #selfNames() {
    return [...new Set([
      this.core?.displayName?.(),
      this.core?.state?.settings?.displayName,
      this.config?.displayName,
    ].map((name) => String(name || '').trim()).filter(Boolean))]
  }

  async #onMessage(rawEvent, next) {
    if (!this.running || !this.#accepts(rawEvent)) return this.#next(next)
    this.noteService()
    this.#rememberReplyContext(rawEvent)
    const event = { ...rawEvent, selfNames: this.#selfNames() }
    try {
      const chat = event.message?.chat || {}
      const groupName = chat.ref?.type === 'direct'
        ? ''
        : await this.#groupName(chat.key, chat.ref?.name, event)
      const members = await this.#members(event)
      let attachments = []
      try {
        attachments = await this.#downloadAttachments(event)
      } catch (error) {
        this.core.audit?.('adapter.dsh_im.attachment_failed', {
          chatId: event.message?.chat?.key || null,
          messageId: event.message?.key || null,
          error: cleanError(error),
        })
      }
      this.core.receiveMessage(toOukEvent(event, members, { attachments, chatName: groupName }))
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

  async #qqGroupContext(chatId) {
    const im = this.#im()
    if (!im || typeof im.chat !== 'function' || typeof im.bot !== 'function') throw new Error('DSH IM 服务不可用')
    const chat = im.chat(chatId)
    if (!chat) throw new Error('找不到 DSH IM 会话')
    const bot = im.bot(chatId)
    if (!bot) throw new Error('找不到 DSH IM 机器人')
    if (bot.platform !== 'qq') throw new Error('这个群管理动作目前只支持 QQ 官方机器人')
    const address = qqAddress(chat)
    if (address.kind !== 'group') throw new Error('只能在 QQ 群聊里使用')
    if (!bot.api || typeof bot.api.request !== 'function') throw new Error('QQ adapter 不提供 API 客户端')
    return { bot, address }
  }

  async deleteMessages({ chatId } = {}, messageIds = []) {
    const im = this.#im()
    if (!im || typeof im.bot !== 'function') throw new Error('DSH IM 服务不可用')
    const bot = im.bot(chatId)
    if (!bot) throw new Error('找不到 DSH IM 机器人')
    const chat = typeof im.chat === 'function' ? im.chat(chatId) : null
    const deleted = []
    const errors = []
    for (const raw of messageIds) {
      const full = String(raw ?? '').trim()
      if (!full) continue
      const id = platformMessageId(full)
      try {
        if (bot.platform === 'qq' && typeof bot.api?.deleteMessage === 'function') {
          if (!chat) throw new Error('找不到 DSH IM 会话')
          await bot.api.deleteMessage(qqAddress(chat), id)
        } else if (typeof bot.handleOf === 'function' && typeof bot.delete === 'function') {
          if (!chat) throw new Error('找不到 DSH IM 会话')
          await bot.delete(bot.handleOf({ id, chat: chat.ref }))
        } else {
          throw new Error('当前 DSH IM 平台不支持撤回消息')
        }
        deleted.push(id)
      } catch (error) {
        errors.push({ messageId: full, error: cleanError(error) })
      }
    }
    this.core.audit?.('adapter.dsh_im.recall', { chatId, deleted: deleted.length, failed: errors.length })
    return { deleted: deleted.length, errors }
  }

  async recallMessages(ref, messageIds = []) {
    return this.deleteMessages(ref, messageIds)
  }

  async groupAction(chatId, action, args = {}) {
    const { bot, address } = await this.#qqGroupContext(chatId)
    const base = `/v2/groups/${encodeURIComponent(address.id)}`
    const request = (method, suffix, data) => bot.api.request(method, `${base}${suffix}`, data === undefined ? {} : { data })
    if (action === 'join_requests') {
      const query = new URLSearchParams()
      if (args.cursor) query.set('cursor', String(args.cursor))
      if (args.limit) query.set('limit', String(args.limit))
      const suffix = `/join_request_list${query.toString() ? `?${query}` : ''}`
      return request('GET', suffix)
    }
    if (action === 'approve_join' || action === 'decline_join') {
      const memberOpenId = memberList(args)[0]
      if (!memberOpenId) throw new Error('要给 memberOpenId')
      const body = { op: action === 'approve_join' ? 'approve' : 'decline' }
      if (args.joinRequestId) body.join_request_id = String(args.joinRequestId)
      if (body.op === 'decline') {
        if (args.reason) body.reject_reason = String(args.reason)
        if (args.blacklist) body.add_to_member_blacklist = true
      }
      return request('POST', `/approval_join_request/${encodeURIComponent(memberOpenId)}`, body)
    }
    if (action === 'mute_state') return request('GET', '/restrict_chat_setting')
    if (action === 'mute' || action === 'unmute') {
      const memberOpenIds = memberList(args)
      if (!memberOpenIds.length) throw new Error('要给群成员 openid')
      let expireAt = ''
      let op = 'del'
      if (action === 'mute') {
        op = args.op === 'update' ? 'update' : 'add'
        expireAt = args.expireAt ? String(args.expireAt) : ''
        if (!expireAt) {
          const minutes = Number(args.minutes)
          if (!Number.isFinite(minutes) || minutes < 1 || minutes > 43200) throw new Error('禁言需要 minutes（1-43200）或 expireAt')
          expireAt = new Date(Date.now() + Math.round(minutes) * 60_000).toISOString()
        }
      }
      const responses = []
      for (const part of chunks(memberOpenIds, 20)) {
        responses.push(await request('POST', '/restrict_chat_setting', {
          members: part.map((memberOpenId) => ({
            op,
            member_openid: memberOpenId,
            mute_expire_at: expireAt,
          })),
        }))
      }
      return { ok: true, memberOpenIds, responses }
    }
    if (action === 'kick') {
      const memberOpenIds = memberList(args)
      if (!memberOpenIds.length) throw new Error('要给群成员 openid')
      const responses = []
      for (const part of chunks(memberOpenIds, 20)) {
        responses.push(await request('POST', '/batch_remove_members', { member_openids: part }))
      }
      return { ok: true, memberOpenIds, responses }
    }
    throw new Error(`不认识的群管理动作：${action}`)
  }

  #sendResult(chatId, result) {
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

  async #sendWithMention(im, chatId, bot, content, fallback, options, mentions) {
    const send = (payload) => (options
      ? im.send(chatId, payload, options)
      : im.send(chatId, payload))
    if (!mentions) return send(content)
    const config = bot?.platform === 'qq' && bot?.config?.markdown !== true ? bot.config : null
    if (config) config.markdown = true
    const restore = () => { if (config) config.markdown = false }
    const plain = async (error) => {
      this.core.audit?.('adapter.dsh_im.mention_failed', { chatId, error: cleanError(error) })
      restore()
      return await send(fallback)
    }
    try {
      const result = await send(content)
      if (result?.status !== 'failed') return result
      return await plain(result.error || 'mention send failed')
    } catch (error) {
      return await plain(error)
    } finally {
      restore()
    }
  }

  #mentionDirectory(chatId) {
    const directory = new Map()
    let conversation = null
    try { conversation = this.core?.conversation?.(this.id, chatId) } catch {}
    if (!conversation?.personId) return directory
    let group = null
    try { group = this.core.person?.(conversation.personId) } catch {}
    if (group?.kind !== 'group') return directory
    for (const member of Array.isArray(group.members) ? group.members : []) {
      const personId = String(member?.personId || '').trim()
      const id = String(member?.externalId ?? member?.id ?? '').trim()
      if (!personId || !id) continue
      directory.set(personId, { id, name: String(member?.name || personId) })
    }
    return directory
  }

  async send({ chatId } = {}, { text = '', replyTo = null } = {}) {
    const im = this.#im()
    if (!im || typeof im.send !== 'function') throw new Error('DSH IM 服务不可用')
    let bot = null
    try { bot = typeof im.bot === 'function' ? im.bot(chatId) : null } catch {}
    const raw = String(text ?? '')
    const directory = this.#mentionDirectory(chatId)
    const content = mentionFragment(raw, directory)
    const fallback = plainMentionText(raw, directory)
    const options = replyTo ? { quote: replyTo } : this.#passiveReply(chatId, bot)
    const result = await this.#sendWithMention(im, chatId, bot, content, fallback, options, containsMention(content))
    return this.#sendResult(chatId, result)
  }

  async sendFile({ chatId } = {}, { path: file, caption = '', replyTo = null } = {}) {
    const im = this.#im()
    if (!im || typeof im.send !== 'function') throw new Error('DSH IM 服务不可用')
    const target = String(file || '')
    if (!target) throw new Error('没有要发送的文件路径')
    const originalName = path.basename(target)
    let pathToSend = target
    let name = originalName
    let bytes = await fsp.readFile(target)
    let extension = path.extname(name).slice(1).toLowerCase()
    let mime = MIME_BY_EXTENSION[extension] || 'application/octet-stream'
    const originalSize = bytes.length
    let temporary = null
    if (shouldShrinkImage({ mime, bytes: bytes.length })) {
      const outDir = path.join(this.core.root || path.join(os.tmpdir(), 'ouk'), 'tmp', 'dsh-im-out')
      const shrunk = await this.imageShrinker(pathToSend, { outDir, targetBytes: IMAGE_UPLOAD_TARGET_BYTES })
      temporary = shrunk.path
      pathToSend = shrunk.path
      name = shrunk.name || `${path.parse(originalName).name}.jpg`
      bytes = await fsp.readFile(pathToSend)
      mime = shrunk.mime || 'image/jpeg'
      this.core.audit?.('adapter.dsh_im.image_shrunk', {
        chatId,
        name: originalName,
        before: originalSize,
        after: bytes.length,
      })
    }
    try {
      const src = `data:${mime};base64,${bytes.toString('base64')}`
      let bot = null
      try { bot = typeof im.bot === 'function' ? im.bot(chatId) : null } catch {}
      const media = mediaElementFor(name, src, bytes.length)
      const note = String(caption ?? '').trim()
      const directory = this.#mentionDirectory(chatId)
      let children = []
      if (note) {
        const content = mentionFragment(note, directory)
        if (typeof content === 'string') {
          children.push({ type: 'text', attrs: { content }, children: [] })
        } else {
          children.push(...content)
        }
      }
      const content = { type: 'message', attrs: {}, children: [...children, media] }
      const fallbackNote = plainMentionText(note, directory)
      const fallback = { type: 'message', attrs: {}, children: fallbackNote
        ? [{ type: 'text', attrs: { content: fallbackNote }, children: [] }, media]
        : [media] }
      const options = replyTo ? { quote: replyTo } : this.#passiveReply(chatId, bot)
      const result = await this.#sendWithMention(im, chatId, bot, content, fallback, options, containsMention(content))
      this.core.audit?.('adapter.dsh_im.file', {
        chatId,
        name,
        size: bytes.length,
        mime,
        ...(temporary ? { originalName, originalSize } : {}),
      })
      return this.#sendResult(chatId, result)
    } finally {
      if (temporary) await fsp.rm(temporary, { force: true }).catch(() => {})
    }
  }
}
