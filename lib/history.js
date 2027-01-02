/**
 * The transcript stays in `state.json` (and is what memory summarising reads);
 * prompts only ever get the tail of it, so context does not grow with the
 * length of the friendship.
 */

const DEFAULT_LIMIT = 400

export function appendHistory(conversation, entry = {}, { limit = DEFAULT_LIMIT } = {}) {
  if (!conversation) return null
  const item = {
    role: entry.role === 'me' ? 'me' : 'friend',
    text: String(entry.text ?? ''),
    ts: Number(entry.ts) || Date.now() / 1000,
  }
  if (entry.name) item.name = String(entry.name)
  if (entry.messageId !== undefined && entry.messageId !== null) item.messageId = entry.messageId
  if (entry.personId) item.personId = entry.personId
  if (entry.addressed !== undefined && entry.addressed !== null) item.addressed = Boolean(entry.addressed)
  if (Array.isArray(entry.mentions) && entry.mentions.length) {
    item.mentions = entry.mentions.slice(0, 12).map((mention) => ({
      id: mention?.id ?? null,
      address: String(mention?.address || ''),
      name: String(mention?.name || ''),
      personId: mention?.personId || null,
      isSelf: Boolean(mention?.isSelf),
      ...(mention?.isBot === true ? { isBot: true } : {}),
    }))
  }
  if (entry.isBot === true) item.isBot = true
  if (['owner', 'admin', 'member'].includes(entry.senderRole)) item.senderRole = entry.senderRole
  if (entry.quote && typeof entry.quote === 'object' && (entry.quote.text || entry.quote.author || entry.quote.authorId || entry.quote.messageId)) {
    item.quote = entry.quote
  }
  if (entry.attachments?.length) item.attachments = entry.attachments
  if (entry.sticker) item.sticker = true
  if (entry.viewType) item.viewType = String(entry.viewType)
  conversation.history ||= []
  // A monotonically increasing seq survives trimming: memory uses it to know
  // exactly how far into the transcript it has already read.
  conversation.historySeq = (Number(conversation.historySeq) || 0) + 1
  item.seq = conversation.historySeq
  conversation.history.push(item)
  if (conversation.history.length > limit) conversation.history.splice(0, conversation.history.length - limit)
  return item
}

/** Timestamps are stored in seconds (that is what the prompts print). */
export function appendIncoming(conversation, message = {}, person = null) {
  return appendHistory(conversation, {
    role: 'friend',
    text: message.text,
    ts: (Number(message.at) || Date.now()) / 1000,
    messageId: message.id,
    quote: message.quote || null,
    attachments: message.attachments || [],
    sticker: Boolean(message.sticker),
    viewType: message.viewType || null,
    name: person?.name || conversation.name || '',
    personId: person?.id || null,
    isBot: person?.isBot === true,
    senderRole: message.senderRole,
    addressed: message.addressed,
    mentions: message.mentions || [],
  })
}

export function appendOutgoing(conversation, text, messageId = null) {
  return appendHistory(conversation, { role: 'me', text, ts: Date.now() / 1000, messageId })
}

export function lastIncoming(conversation) {
  const history = conversation?.history || []
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i].role !== 'me') return history[i]
  }
  return null
}

export function countSince(conversation, ts) {
  return (conversation?.history || []).filter((item) => Number(item.ts) >= ts).length
}

/** The transcript as the settings page shows it: one line per message. */
export function formatTranscript(conversation, { limit = 400 } = {}) {
  const history = conversation?.history || []
  const tail = history.slice(-limit)
  return tail
    .map((item) => `${item.role === 'me' ? '我' : item.role === 'system' ? '系统' : '对方'}: ${String(item.text || '').replace(/\n/g, ' ')}`)
    .join('\n')
}

/**
 * Replace a transcript from the settings page. Lines are "我: …" / "对方: …";
 * anything else counts as the other side speaking. Timestamps are renumbered
 * so the order stays consistent; `historySeq` keeps growing (memory uses it).
 */
export function replaceTranscript(conversation, text) {
  if (!conversation) return 0
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n').map((line) => line.trim()).filter(Boolean)
  const now = Date.now() / 1000
  conversation.history = lines.map((line, index) => {
    const match = /^(我|对方|他|她|系统)[:：]\s*(.*)$/.exec(line)
    const role = match ? (match[1] === '我' ? 'me' : match[1] === '系统' ? 'system' : 'friend') : 'friend'
    const body = match ? match[2] : line
    conversation.historySeq = (Number(conversation.historySeq) || 0) + 1
    return { role, text: body, ts: now - (lines.length - index) / 1000, seq: conversation.historySeq }
  })
  // Memory already read up to here; do not re-summarise the edited lines.
  conversation.memoryUpto = conversation.historySeq
  if (conversation.isGroup) {
    conversation.groupThoughtSeq = conversation.historySeq
    conversation.groupJudgeSeq = conversation.historySeq
  }
  return conversation.history.length
}
