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
  if (entry.quote?.text) item.quote = entry.quote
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
