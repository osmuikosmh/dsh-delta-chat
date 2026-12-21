const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function normalizeMentionText(text, mentions = []) {
  const source = String(text ?? '')
  if (!source || !Array.isArray(mentions) || !mentions.length) return source
  const replacements = new Map()
  for (const mention of mentions) {
    const personId = String(mention?.personId || '').trim()
    if (!personId) continue
    const placeholder = `[@${personId}]`
    for (const token of [mention.id, mention.address, mention.name]) {
      const value = String(token || '').trim().toLowerCase()
      if (value) replacements.set(value, placeholder)
    }
  }
  if (!replacements.size) return source
  const tokens = [...replacements.keys()]
    .sort((left, right) => right.length - left.length)
    .map(escapeRegExp)
  const pattern = new RegExp(`(?<![A-Za-z0-9_])@(${tokens.join('|')})`, 'gi')
  return source.replace(pattern, (whole, token) => replacements.get(String(token).toLowerCase()) || whole)
}
