import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

export const MAX_HANDOVER_CHARS = 2000

export function groupHandoverPath(core, group) {
  if (!group || group.kind !== 'group' || !group.id || typeof core?.personDir !== 'function') return ''
  return path.join(core.personDir(group.id), 'handover.md')
}

export function cleanHandover(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').trim()
}

export function readGroupHandover(core, group) {
  const target = groupHandoverPath(core, group)
  if (!target) return ''
  try {
    return cleanHandover(fs.readFileSync(target, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return ''
    throw error
  }
}

export async function writeGroupHandover(core, group, value) {
  const target = groupHandoverPath(core, group)
  if (!target) throw new Error('只有群聊才有交接文档')
  const text = cleanHandover(value)
  if (text.length > MAX_HANDOVER_CHARS) throw new Error(`交接文档最多 ${MAX_HANDOVER_CHARS} 字`)
  await fsp.mkdir(path.dirname(target), { recursive: true })
  await fsp.writeFile(target, text ? `${text}\n` : '')
  return text
}

export function clipHandover(text, max = 900) {
  const value = cleanHandover(text)
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}
