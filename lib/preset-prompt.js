const BUILT_IN_PRESET_NAMES = {
  standard: '标准模式',
  chat: '聊天模式',
  ptc: 'PTC 模式',
  minimal: '极简模式',
  cordis: '创造模式',
}

export function presetDisplayName(id, name = '') {
  const own = String(name || '').trim()
  if (own && own !== String(id || '')) return own
  return BUILT_IN_PRESET_NAMES[String(id || '')] || own || String(id || '')
}

function unquoteScalar(raw) {
  const value = String(raw || '').trim()
  if (!value) return ''
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try { return JSON.parse(value) } catch { return value.slice(1, -1) }
  }
  return value
}

/** Read the persona prefix out of a DSH agent preset's declared plugin list. */
export function presetPersonaPrompt(content) {
  const lines = String(content || '').split(/\r?\n/)
  const entries = []
  let current = null
  for (const line of lines) {
    if (/^-\s/.test(line)) {
      if (current) entries.push(current)
      current = [line]
    } else if (current) {
      current.push(line)
    }
  }
  if (current) entries.push(current)
  for (const entry of entries) {
    if (!entry.some((line) => /^\s+name:\s*['"]?@deepseek-ai\/dsh-persona['"]?\s*$/.test(line))) continue
    for (let index = 0; index < entry.length; index += 1) {
      const match = entry[index].match(/^(\s*)prefix:\s*(.*)$/)
      if (!match) continue
      const indent = match[1].length
      const raw = match[2].trim()
      if (/^[|>][+-]?\d*$/.test(raw)) {
        const block = []
        for (let next = index + 1; next < entry.length; next += 1) {
          const line = entry[next]
          if (!line.trim()) {
            block.push('')
            continue
          }
          const leading = line.match(/^\s*/)[0].length
          if (leading <= indent) break
          block.push(line)
        }
        while (block.length && block[block.length - 1] === '') block.pop()
        const margin = Math.min(...block.filter(Boolean).map((line) => line.match(/^\s*/)[0].length))
        const text = block.map((line) => line.trim() ? line.slice(margin) : '').join('\n')
        return (raw.startsWith('>') ? text.replace(/\n+/g, ' ') : text).trim()
      }
      const text = unquoteScalar(raw)
      if (text) return text
    }
  }
  return ''
}
