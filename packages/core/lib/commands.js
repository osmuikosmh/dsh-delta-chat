/**
 * Slash commands are text a friend (or the owner) types into a chat, not tool
 * calls. The core only knows the *shape* — `/name argument` and an owner gate —
 * while each adapter supplies its own commands (relays belong to one transport; a
 * Signal adapter may have none).
 */

import { handlePair, pairCode } from './pairing.js'

const COMMAND = /^[/／]([\w\u4e00-\u9fff-]+)\s*([\s\S]*)$/

/** Is this text a command at all? `/` alone is just a slash. */
export function parseCommand(text) {
  const match = COMMAND.exec(String(text || '').trim())
  if (!match) return null
  return { name: match[1].toLowerCase(), arg: match[2].trim() }
}

export function adapterCommands(core, adapterId) {
  const record = core.adapters?.get(String(adapterId || ''))
  if (!record || typeof record.adapter?.commands !== 'function') return []
  try {
    const list = record.adapter.commands()
    return Array.isArray(list) ? list.filter((item) => item && item.name) : []
  } catch {
    return []
  }
}

/** Every command mounted by every adapter, for /help. */
export function allCommands(core) {
  const out = []
  for (const [adapterId, record] of core.adapters || []) {
    for (const command of adapterCommands(core, adapterId)) out.push({ ...command, adapterId })
  }
  return out
}

/**
 * Find and, if allowed, run the command. Returns:
 *  - null  : not a known command, treat the text as normal chat
 *  - true  : handled (including "you may not do that"), the turn is done
 */
export async function runCommand(core, { conversation, person, text }) {
  const parsed = parseCommand(text)
  if (!parsed) return null
  if (['pair', '绑定'].includes(parsed.name)) {
    const result = await handlePair(core, { conversation, person, arg: parsed.arg })
    await core.outbound.sayText(conversation, result.text)
    return true
  }
  if (['help', '帮助', '?', '？'].includes(parsed.name)) {
    await core.outbound.sayText(conversation, helpText(core, conversation))
    return true
  }
  const commands = adapterCommands(core, conversation.adapterId)
  const command = commands.find((item) => item.name === parsed.name || item.aliases?.includes(parsed.name))
  if (!command) return null
  const ownerOnly = command.ownerOnly !== false
  if (ownerOnly && !person?.isOwner) {
    await core.outbound.sayText(conversation, '这条命令只有主人能用。')
    core.audit('command.denied', { name: parsed.name, personId: person?.id || null })
    return true
  }
  core.audit('command.run', { name: parsed.name, arg: parsed.arg.slice(0, 120), adapterId: conversation.adapterId })
  try {
    const answer = await command.run({ core, conversation, person, arg: parsed.arg })
    if (answer) await core.outbound.sayText(conversation, String(answer))
  } catch (error) {
    core.audit('command.failed', { name: parsed.name, error: String(error?.message || error) })
    await core.outbound.sayText(conversation, `命令没成功：${error?.message || error}`)
  }
  return true
}

export function helpText(core) {
  const lines = ['可用命令：', '/help 看这份说明']
  for (const command of allCommands(core)) {
    const owner = command.ownerOnly === false ? '' : '（主人）'
    lines.push(`/${command.name} ${command.description || ''}${owner}`.trim())
  }
  return lines.join('\n')
}
