/**
 * Two command families, split by who can actually do the work:
 *
 *   /status      → the kernel: people, conversations, memory, schedules
 *   //relay      → one transport: relays, invites, message ids
 *
 * A single slash never reaches a transport, so a transport cannot smuggle its
 * own vocabulary into the kernel's namespace; `//help` is how a transport
 * publishes what it added.
 */

import { handlePair, pairCode } from './pairing.js'

const KERNEL = /^[/／]([\w\u4e00-\u9fff-]+)\s*([\s\S]*)$/
const ADAPTER = /^[/／]{2}([\w\u4e00-\u9fff-]+)\s*([\s\S]*)$/

/** `{ scope: 'kernel' | 'adapter', name, arg }`, or null for plain chat. */
export function parseCommand(text) {
  const raw = String(text || '').trim()
  const adapter = ADAPTER.exec(raw)
  if (adapter) return { scope: 'adapter', name: adapter[1].toLowerCase(), arg: adapter[2].trim() }
  const kernel = KERNEL.exec(raw)
  if (kernel) return { scope: 'kernel', name: kernel[1].toLowerCase(), arg: kernel[2].trim() }
  return null
}

const match = (command, name) => command.name === name || (command.aliases || []).includes(name)

const KERNEL_COMMANDS = [
  {
    name: 'help',
    aliases: ['帮助', '?', '？'],
    description: '看内核能做什么',
    // Anyone may read the list; the commands themselves keep their gates.
    ownerOnly: false,
    run: ({ core }) => helpText(core),
  },
  {
    name: 'status',
    aliases: ['状态'],
    description: '内核状态：运行情况、适配器、人数、会话数',
    run: ({ core }) => core.statusText(),
  },
  {
    name: 'pair',
    aliases: ['绑定'],
    description: '认主人：/pair 六位配对码',
    // Must be open to everyone, or nobody could ever become the owner.
    ownerOnly: false,
    run: async ({ core, conversation, person, arg }) => (await handlePair(core, { conversation, person, arg })).text,
  },
  {
    name: 'unpair',
    aliases: ['解绑'],
    description: '解除主人绑定，之后重新发 /pair 六位配对码认主人',
    run: async ({ core }) => {
      const code = await core.clearOwner()
      return `解绑了。新的配对码：${code}（发 /pair ${code} 认主人）`
    },
  },
  {
    name: 'whoami',
    aliases: ['我是谁'],
    description: '看我在内核里是谁（是不是主人、有哪些地址）',
    run: ({ core, person }) => {
      if (!person) return '内核里还没有你这个人。'
      const ids = (person.identities || []).map((item) => `${item.adapterId}:${item.address}`)
      return [
        `${person.name || person.id}${person.isOwner ? '（主人）' : ''}`,
        `id：${person.id}`,
        ids.length ? `地址：${ids.join('、')}` : '还没有地址',
        `长期记忆：${String(person.longMemory || '').length} 字，记忆条目 ${Object.keys(person.memories || {}).length} 条`,
      ].join('\n')
    },
  },
  {
    name: 'people',
    aliases: ['人', '用户'],
    description: '列出内核里的所有人',
    run: ({ core }) => {
      const people = Object.values(core.state.people || {})
      if (!people.length) return '还没有人。'
      return people.map((person) => `${person.isOwner ? '★' : '·'} ${person.name || person.id}（${(person.identities || []).map((item) => item.address).join(' / ') || '无地址'}）`).join('\n')
    },
  },
  {
    name: 'memory',
    aliases: ['记忆'],
    description: '看这个人的长期记忆和记忆条目',
    run: ({ core, person }) => {
      if (!person) return '内核里还没有你这个人。'
      const memorised = person.longMemory ? String(person.longMemory) : '（空）'
      const items = Object.entries(person.memories || {})
      const list = items.length ? items.map(([key, value]) => `· ${key}：${String(value)}`).join('\n') : '（没有条目）'
      return `长期记忆：\n${memorised}\n\n记忆条目：\n${list}`
    },
  },
  {
    name: 'move',
    aliases: ['搬到'],
    description: '把本会话最近几条消息搬到另一个会话：/move 目标会话ID [条数]',
    run: async ({ core, conversation, arg }) => {
      const [target, count] = String(arg || '').trim().split(/\s+/)
      if (!target) return '用法：/move 目标会话ID [条数]，会话ID 见 /status 或 /people'
      const record = core.adapters.get(conversation.adapterId)
      const adapter = record?.adapter
      if (typeof adapter?.moveMessages !== 'function') return '这个适配器不支持搬消息。'
      const limit = Math.min(Math.max(Number(count) || 10, 1), 50)
      const ids = (conversation.history || [])
        .filter((entry) => entry.messageId !== undefined && entry.messageId !== null)
        .slice(-limit)
        .map((entry) => entry.messageId)
      if (!ids.length) return '本会话没有可搬的消息 id。'
      const result = await adapter.moveMessages({ chatId: conversation.chatId }, ids, target)
      return `搬了 ${result?.moved ?? ids.length} 条到 ${target}`
    },
  },
  {
    name: 'pair-code',
    aliases: ['配对码'],
    description: '把配对码发出来（只在还没有主人时有用）',
    ownerOnly: false,
    run: ({ core }) => {
      const code = pairCode(core)
      return code ? `配对码：${code}（让主人发 /pair ${code}）` : '已经有主人了。'
    },
  },
]

export function kernelCommands() {
  return KERNEL_COMMANDS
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

/** Every command mounted by every adapter, for the settings page and logs. */
export function allCommands(core) {
  const out = []
  for (const [adapterId, record] of core.adapters || []) {
    for (const command of adapterCommands(core, adapterId)) out.push({ ...command, adapterId })
  }
  return out
}

async function say(core, conversation, text) {
  if (text) await core.outbound.sayText(conversation, String(text))
}

/**
 * Find and, if allowed, run the command. Returns:
 *  - null  : not a known command, treat the text as normal chat
 *  - true  : handled (including "you may not do that"), the turn is done
 */
export async function runCommand(core, { conversation, person, text }) {
  const parsed = parseCommand(text)
  if (!parsed) return null

  const commands = parsed.scope === 'kernel' ? KERNEL_COMMANDS : adapterCommands(core, conversation.adapterId)
  const command = commands.find((item) => match(item, parsed.name))

  if (!command) {
    if (parsed.scope === 'adapter') {
      if (['help', '帮助', '?'].includes(parsed.name)) {
        await say(core, conversation, adapterHelpText(core, conversation.adapterId))
        return true
      }
      // The messenger has no such command: answer with its help rather than
      // letting the chat model improvise an answer about a command that does
      // not exist.
      await say(core, conversation, `没有 //${parsed.name} 这条命令。\n\n${adapterHelpText(core, conversation.adapterId)}`)
      return true
    }
    await say(core, conversation, `没有 /${parsed.name} 这条命令。\n\n${helpText(core)}`)
    return true
  }

  const ownerOnly = command.ownerOnly !== false
  // The caller's person object can be a snapshot taken before it was promoted,
  // so ask the core who the owner is.
  const personId = person?.personId || person?.id || null
  const isOwner = Boolean(person?.isOwner) || (personId !== null && core.ownerPerson?.()?.id === personId)
  if (ownerOnly && !isOwner) {
    await say(core, conversation, '这条命令只有主人能用。')
    core.audit('command.denied', { scope: parsed.scope, name: parsed.name, personId: person?.id || null })
    return true
  }
  core.audit('command.run', {
    scope: parsed.scope,
    name: parsed.name,
    arg: parsed.arg.slice(0, 120),
    adapterId: conversation.adapterId,
  })
  try {
    const answer = await command.run({ core, conversation, person, arg: parsed.arg })
    await say(core, conversation, answer)
  } catch (error) {
    core.audit('command.failed', { scope: parsed.scope, name: parsed.name, error: String(error?.message || error) })
    await say(core, conversation, `命令没成功：${error?.message || error}`)
  }
  return true
}

export function helpText() {
  const lines = ['内核命令（一个斜杠）：']
  for (const command of KERNEL_COMMANDS) {
    const gate = command.ownerOnly === false ? '' : '（主人）'
    lines.push(`/${command.name} ${command.description || ''}${gate}`.trim())
  }
  return lines.join('\n')
}

export function adapterHelpText(core, adapterId) {
  const label = core.adapterLabel(adapterId)
  const commands = adapterCommands(core, adapterId)
  if (!commands.length) return `${label} 没有自己的命令。`
  const lines = [`${label} 的命令（两个斜杠，只在这个适配器里有效）：`]
  for (const command of commands) {
    const gate = command.ownerOnly === false ? '' : '（主人）'
    lines.push(`//${command.name} ${command.description || ''}${gate}`.trim())
  }
  return lines.join('\n')
}
