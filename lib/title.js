// Session titles are built, not written by a model: "[type] what it is about".
// That keeps them free, instant, and impossible to blow a token budget on.
const LABELS = {
  owner: '对话',
  friend: '对话',
  translate: '翻译',
  judge: '分类',
  memory: '记忆',
}

/** First `max` characters of `text`, newlines flattened. */
function clip(text, max) {
  return Array.from(String(text || '').replace(/\s+/g, ' ').trim()).slice(0, max).join('')
}

/**
 * @param {object} input
 * @param {string} input.kind   owner | friend | translate | judge | memory
 * @param {object} [input.chat] chat record, used to find the latest incoming text
 * @param {string} [input.extra] explicit subject (file name, topic, ...)
 */
export function sessionTitleText({ kind = 'friend', chat = null, extra = '' } = {}) {
  const label = LABELS[kind] || '对话'
  let info = String(extra || '').replace(/\s+/g, ' ').trim()
  if (!info && chat) {
    const last = [...(chat.history || [])].reverse().find((item) => item.role === 'friend' && String(item.text || '').trim())
    info = String(last?.text || '')
  }
  info = clip(info, 24)
  return `[${label}] ${info || '新的对话'}`
}
