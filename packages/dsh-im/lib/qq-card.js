const MAX_CARD_CHARS = 6000
const MAX_FIELD_CHARS = 1200

function cleanText(value) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
}

function escapeXml(value) {
  return cleanText(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function clip(value, limit) {
  const text = cleanText(value)
  if (text.length <= limit) return text
  return `${text.slice(0, Math.max(0, limit - 1))}…`
}

function arkData(node) {
  if (!node || node.type !== 'raw') return null
  const attrs = node.attrs || {}
  if (attrs.platform !== 'qq' || attrs.type !== 'ark') return null
  let data = attrs.data
  if (typeof data === 'string') {
    try { data = JSON.parse(data) } catch { return null }
  }
  return data && typeof data === 'object' && !Array.isArray(data) ? data : null
}

function rootsOf(content) {
  if (Array.isArray(content?.children)) return content.children
  if (Array.isArray(content)) return content
  return []
}

/** Find QQ ARK cards in a stored DSH IM content tree. */
export function qqCards(message) {
  const cards = []
  const visit = (node) => {
    if (!node || typeof node !== 'object') return
    const data = arkData(node)
    if (data) cards.push(data)
    if (Array.isArray(node.children)) for (const child of node.children) visit(child)
  }
  for (const node of rootsOf(message?.content)) visit(node)
  return cards
}

function cardXml(data) {
  const extra = []
  const fields = data.fields && typeof data.fields === 'object' && !Array.isArray(data.fields) ? data.fields : null
  if (fields) {
    for (const [name, value] of Object.entries(fields)) {
      if (value === undefined) continue
      extra.push(`  <field name="${escapeXml(clip(name, 80))}">${escapeXml(clip(typeof value === 'object' ? JSON.stringify(value) : value, MAX_FIELD_CHARS))}</field>`)
    }
  }
  for (const [name, value] of Object.entries(data)) {
    if (['ark_type', 'ark_name', 'prompt', 'fields'].includes(name) || value === undefined) continue
    extra.push(`  <extra name="${escapeXml(clip(name, 80))}">${escapeXml(clip(typeof value === 'object' ? JSON.stringify(value) : value, MAX_FIELD_CHARS))}</extra>`)
  }
  const attrs = [
    `type="${escapeXml(clip(data.ark_type || 'unknown', 60))}"`,
    `name="${escapeXml(clip(data.ark_name || '', 120))}"`,
    `prompt="${escapeXml(clip(data.prompt || '', 300))}"`,
  ].join(' ')
  const xml = [`<qq-card ${attrs}>`, ...extra, '</qq-card>'].join('\n')
  if (xml.length <= MAX_CARD_CHARS) return xml
  return `${xml.slice(0, MAX_CARD_CHARS - 12)}\n</qq-card>`
}

/** Render every QQ ARK card in a message as readable XML text for the model. */
export function qqCardBlock(message) {
  const cards = qqCards(message).map(cardXml)
  if (!cards.length) return ''
  return ['[QQ 卡片]', ...cards].join('\n')
}

export function hasUnavailableQqCard(message, text = '') {
  if (qqCards(message).length) return false
  return /\[群机器人\]请使用新版手机QQ进行查看/.test(String(text || ''))
}

export function unavailableCardNote() {
  return '[QQ 卡片] 平台没有提供卡片正文，只返回了“请使用新版手机QQ查看”的占位提示。'
}
