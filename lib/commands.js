/**
 * Two command families, split by who can actually do the work:
 *
 *   <kernel prefix>status  → the kernel: people, conversations, memory, schedules
 *   <adapter prefix>relay  → one transport: relays, invites, message ids
 *
 * Prefixes belong to the adapter: it returns `{ kernel, adapter }` from
 * `commandPrefixes()`, each a string or an array of strings. The kernel never
 * assumes a slash, so another transport can use `!` / `!!` or anything else.
 */

import { handlePair } from './pairing.js'
import { issueMergeCode, redeemMergeCode } from './merge.js'

const COMMAND = /^([\w\u4e00-\u9fff-]+)\s*([\s\S]*)$/

function normalizePrefixes(value) {
  const list = Array.isArray(value) ? value : value == null ? [] : [value]
  return [...new Set(list.map((item) => String(item).trim()).filter(Boolean))]
}

/** The command prefixes the adapter itself declares, normalized to arrays. */
export function commandPrefixesFor(core, adapterId) {
  const record = core.adapters?.get(String(adapterId || ''))
  let raw = null
  if (typeof record?.adapter?.commandPrefixes === 'function') {
    try { raw = record.adapter.commandPrefixes() } catch { raw = null }
  }
  return {
    kernel: normalizePrefixes(raw?.kernel),
    adapter: normalizePrefixes(raw?.adapter),
  }
}

/** `{ scope: 'kernel' | 'adapter', prefix, name, arg }`, or null for plain chat. */
export function parseCommand(text, prefixes = {}) {
  const raw = String(text || '').trim()
  if (!raw) return null
  const candidates = []
  for (const scope of ['adapter', 'kernel']) {
    for (const prefix of normalizePrefixes(prefixes?.[scope])) candidates.push({ scope, prefix })
  }
  candidates.sort((a, b) => b.prefix.length - a.prefix.length || (a.scope === b.scope ? 0 : a.scope === 'kernel' ? -1 : 1))
  for (const { scope, prefix } of candidates) {
    if (!raw.startsWith(prefix)) continue
    const match = COMMAND.exec(raw.slice(prefix.length))
    if (!match) continue
    return { scope, prefix, name: match[1].toLowerCase(), arg: match[2].trim() }
  }
  return null
}

const match = (command, name) => command.name === name || (command.aliases || []).includes(name)

function resolveDeleteTarget(core, needle) {
  const wanted = String(needle || '').trim().toLowerCase()
  if (!wanted) return { error: '要指定一个用户。' }
  const people = Object.values(core.state.people || {}).filter((person) => person)
  const values = (person) => [
    person.id,
    person.name,
    ...(person.kind === 'group' ? [person.groupKey, person.adapterId] : []),
    ...(Array.isArray(person.identities) ? person.identities.flatMap((identity) => [identity.adapterId, identity.address]) : []),
  ].filter(Boolean).map((value) => String(value).trim().toLowerCase())
  let matches = people.filter((person) => String(person.id || '').toLowerCase() === wanted)
  if (!matches.length) matches = people.filter((person) => values(person).includes(wanted))
  if (!matches.length) {
    const merged = []
    for (const person of people) {
      if (person.kind === 'group') continue
      for (const id of core.mergedUserIds?.(person.id) || []) {
        const item = (person.mergedUsers || []).find((entry) => String(entry?.id || '') === id)
        const name = item?.name || person.mergedProfiles?.[id]?.name || id
        if (String(id).toLowerCase() === wanted || String(name).toLowerCase() === wanted) merged.push({ person, memberId: id })
      }
    }
    if (merged.length === 1) return merged[0]
    if (merged.length > 1) {
      return { error: `「${needle}」匹配到多个合并用户：${merged.slice(0, 8).map(({ person, memberId }) => `${memberId}（${person.name || person.id}）`).join('、')}。` }
    }
  }
  if (!matches.length) matches = people.filter((person) => values(person).some((value) => value.includes(wanted)))
  if (!matches.length) return { error: `找不到用户或群聊「${needle}」。` }
  if (matches.length > 1) {
    const names = matches.slice(0, 8).map((person) => `${person.name || person.id}（${person.id}）`).join('、')
    return { error: `「${needle}」匹配到多个用户：${names}。请写更完整的名字、id 或地址。` }
  }
  return { person: matches[0] }
}

function deletePreview(core, person, scope, prefix, memberId = null) {
  if (person.kind === 'group') {
    return [
      `将删除群聊「${person.name || person.id}」（id：${person.id}）。`,
      '范围：删除内核里的群记录、群会话、日程、记忆和工作区；群成员和平台上的群不受影响。',
      `确认删除：${prefix}delete confirm ${person.id}`,
      '不执行就忽略这条命令。',
    ].join('\n')
  }
  const identities = Array.isArray(person.identities) ? person.identities : []
  const byAdapter = new Map()
  for (const identity of identities) {
    const adapterId = String(identity?.adapterId || '').trim()
    if (!adapterId) continue
    if (!byAdapter.has(adapterId)) byAdapter.set(adapterId, [])
    byAdapter.get(adapterId).push(String(identity.address || ''))
  }
  const adapterList = [...byAdapter].map(([adapterId, addresses]) => {
    const record = core.adapters?.get(adapterId)
    const state = !record ? '当前未运行'
      : typeof record.adapter?.deleteUser === 'function' ? '可删除' : '不支持删除'
    return `${adapterId}（${addresses.filter(Boolean).join('、') || '无地址'}，${state}）`
  })
  const lines = [
    `将删除用户「${person.name || person.id}」（id：${person.id}）。`,
    scope === 'adapter'
      ? '范围：只删除适配器里的联系人；内核用户、记忆、会话和主人状态保留。'
      : '范围：删除适配器里的联系人，并删除内核用户、记忆、会话和日程。',
    adapterList.length ? `适配器：${adapterList.join('；')}` : '适配器：没有绑定地址。',
  ]
  if (scope === 'all' && person.isOwner) lines.push('注意：这是当前主人，确认后会解除主人绑定。')
  const confirmId = memberId || person.id
  lines.push(`确认删除：${prefix}delete confirm ${scope === 'adapter' ? 'adapter ' : ''}${confirmId}`)
  if (memberId) lines.push(`这是合并用户组里的用户「${person.mergedUsers?.find((item) => item.id === memberId)?.name || person.mergedProfiles?.[memberId]?.name || memberId}」；其他合并用户会保留为独立用户。`)
  const mergedIds = person.kind === 'group' ? [] : (core.mergedUserIds?.(person.id) || [])
  if (mergedIds.length && !memberId) {
    const names = mergedIds.map((id) => `${person.mergedUsers?.find((item) => item.id === id)?.name || person.mergedProfiles?.[id]?.name || id}（${id}）`)
    lines.push(`这是合并用户组，合并用户：${names.join('、')}。`)
    lines.push(`删除其中一个用户：${prefix}delete confirm ${person.id} 删除主用户；也可在 confirm 后写其他合并用户的名字或 id，先分离再删除它。`)
    lines.push(`删除整个合并用户组：${prefix}delete group confirm ${person.id}`)
  }
  lines.push(scope === 'adapter'
    ? `要连内核一起删：${prefix}delete ${person.id}`
    : `只删适配器联系人：${prefix}delete adapter ${person.id}`)
  lines.push('不执行就忽略这条命令。')
  return lines.join('\n')
}

const KERNEL_COMMANDS = [
  {
    name: 'help',
    aliases: ['帮助', '?', '？'],
    description: '看内核能做什么',
    // Anyone may read the list; the commands themselves keep their gates.
    ownerOnly: false,
    run: ({ core, conversation }) => helpText(core, conversation?.adapterId),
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
    description: '认主人：不带参数生成 60 秒配对码（在设置页查看），带六位配对码完成绑定',
    // Must be open to everyone, or nobody could ever become the owner.
    ownerOnly: false,
    run: async ({ core, conversation, person, arg, prefix }) => (await handlePair(core, { conversation, person, arg, prefix })).text,
  },
  {
    name: 'merge',
    aliases: ['合并', '合并用户'],
    description: '跨适配器合并用户：不带参数生成 60 秒匹配码，在另一个适配器输入这串六位匹配码',
    ownerOnly: false,
    run: async ({ core, conversation, person, arg }) => {
      const personId = person?.personId || person?.id || conversation?.personId || ''
      if (!personId) return '认不出你是谁，先发一句话再合并。'
      const typed = String(arg || '').trim()
      if (!typed) {
        const entry = await issueMergeCode(core, { personId, adapterId: conversation?.adapterId })
        return `合并码：${entry.code}（60 秒内有效）。到另一个适配器上使用那边的合并命令，输入这串六位码。`
      }
      const result = await redeemMergeCode(core, {
        personId,
        adapterId: conversation?.adapterId,
        code: typed,
      })
      if (!result.ok) return result.error
      return `合并好了：${result.fromName} 已并入 ${result.toName}。`
    },
  },
  {
    name: 'unpair',
    aliases: ['解绑'],
    description: '解除主人绑定，之后重新生成配对码认主人',
    run: async ({ core, prefix }) => {
      await core.clearOwner()
      return `解绑了。需要重新认主人时，先发 ${prefix}pair 生成 60 秒配对码，再到设置页查看。`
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
      const people = Object.values(core.state.people || {}).filter((person) => person?.kind !== 'group')
      if (!people.length) return '还没有人。'
      return people.map((person) => `${person.isOwner ? '★' : '·'} ${person.name || person.id}（${(person.identities || []).map((item) => item.address).join(' / ') || '无地址'}）`).join('\n')
    },
  },
  {
    name: 'delete',
    aliases: ['删除', '删除用户'],
    description: '删除用户或群聊：先预览，再确认；用户可只删适配器联系人；合并组可加 group 删除整组',
    run: async ({ core, arg, prefix }) => {
      const tokens = String(arg || '').trim().split(/\s+/).filter(Boolean)
      let confirm = false
      let scope = 'all'
      let mergeScope = ''
      let index = 0
      while (index < tokens.length) {
        const token = tokens[index].toLowerCase()
        if (token === 'confirm' || token === '确认') { confirm = true; index += 1; continue }
        if (token === 'adapter' || token === '适配器' || token === '仅适配器' || token === 'only') { scope = 'adapter'; index += 1; continue }
        if (token === 'all' || token === '全部' || token === '两边') { scope = 'all'; index += 1; continue }
        if (token === 'group' || token === '合并组' || token === '整组') { mergeScope = 'group'; index += 1; continue }
        break
      }
      const needle = tokens.slice(index).join(' ').trim()
      if (!needle) return `用法：${prefix}delete [adapter] <用户或群聊> 预览；${prefix}delete confirm [adapter] <用户或群聊> 执行。`
      const target = resolveDeleteTarget(core, needle)
      if (target.error) return target.error
      if (target.person.kind === 'group' && scope === 'adapter') {
        return '群聊没有适配器联系人可删，只能删除内核里的群记录。'
      }
      if (!confirm) return deletePreview(core, target.person, scope, prefix, target.memberId || null)
      if (mergeScope === 'group' && scope !== 'all') return '删除整个合并用户组只能内核全删，不能只删适配器联系人。'
      const mergedIds = target.person.kind === 'group' ? [] : (core.mergedUserIds?.(target.person.id) || [])
      if (mergeScope === 'group' && !mergedIds.length) return '这个用户不是合并用户组，不需要 group。'
      const memberId = target.memberId || (mergedIds.length && mergeScope !== 'group' ? target.person.id : null)
      const result = await core.deletePerson({
        personId: target.person.id,
        scope,
        confirm: true,
        memberId,
        mergeScope,
      })
      return result.summary
    },
  },
  {
    name: 'clearcache',
    aliases: ['清理缓存', '清缓存'],
    description: '清理工作区里已经用不着的文件：先预览预计释放空间和工作区占用，再带 confirm 确认删除',
    run: async ({ core, conversation, person, arg }) => {
      if (typeof core.clearCache !== 'function') return '内核还没有提供清理缓存功能。'
      const personId = conversation?.personId || person?.personId || person?.id || ''
      const action = String(arg || '').trim().toLowerCase()
      const options = { personId, conversation }
      if (action === 'confirm' || action === '确认' || action === '确定') options.confirm = true
      else if (action === 'cancel' || action === '取消') options.cancel = true
      else if (action) return '用法：/clearcache 生成清理预览；/clearcache confirm 确认删除；/clearcache cancel 取消。'
      const result = await core.clearCache(options)
      return result?.summary || result?.error || '操作完成。'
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
    description: '把本会话最近几条消息搬到另一个会话：给目标会话ID [条数]',
    run: async ({ core, conversation, arg, prefix }) => {
      const [target, count] = String(arg || '').trim().split(/\s+/)
      if (!target) return `用法：${prefix}move 目标会话ID [条数]，会话ID 见 ${prefix}status 或 ${prefix}people`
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
  // Slash-command output never enters history: the transcript is for what the
  // two people said to each other, and a help table would poison both the
  // memory keeper and the "原文记录" view.
  if (text) await core.outbound.sayText(conversation, String(text), { remember: false })
}

function commandsForScope(core, conversation, scope) {
  return scope === 'kernel' ? KERNEL_COMMANDS : adapterCommands(core, conversation.adapterId)
}

/** The commands this conversation can execute, for the group command judge. */
export function commandCatalog(core, adapterId) {
  const entries = []
  for (const command of KERNEL_COMMANDS) {
    entries.push({
      scope: 'kernel',
      name: command.name,
      aliases: Array.isArray(command.aliases) ? command.aliases.slice() : [],
      description: String(command.description || ''),
      ownerOnly: command.ownerOnly !== false,
    })
  }
  for (const command of adapterCommands(core, adapterId)) {
    entries.push({
      scope: 'adapter',
      name: command.name,
      aliases: Array.isArray(command.aliases) ? command.aliases.slice() : [],
      description: String(command.description || ''),
      ownerOnly: command.ownerOnly !== false,
    })
  }
  return entries
}

/** Resolve a concrete command in a scope, accepting aliases. */
export function resolveCommand(core, { conversation, scope, name }) {
  const wanted = String(name || '').trim().toLowerCase()
  if (!wanted) return null
  const commands = commandsForScope(core, conversation, scope === 'adapter' ? 'adapter' : 'kernel')
  return commands.find((item) => match(item, wanted)) || null
}

async function runResolved(core, { conversation, person, parsed, command, prefixes }) {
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
    const answer = await command.run({ core, conversation, person, arg: parsed.arg, prefix: parsed.prefix, prefixes })
    await say(core, conversation, answer)
  } catch (error) {
    core.audit('command.failed', { scope: parsed.scope, name: parsed.name, error: String(error?.message || error) })
    await say(core, conversation, `命令没成功：${error?.message || error}`)
  }
  return true
}

async function runParsed(core, { conversation, person, parsed, prefixes }) {
  const commands = commandsForScope(core, conversation, parsed.scope)
  const command = commands.find((item) => match(item, parsed.name))

  if (!command) {
    if (parsed.scope === 'adapter') {
      if (['help', '帮助', '?', '？'].includes(parsed.name)) {
        await say(core, conversation, adapterHelpText(core, conversation.adapterId))
        return true
      }
      // The messenger has no such command: answer with its help rather than
      // letting the chat model improvise an answer about a command that does
      // not exist.
      await say(core, conversation, `没有 ${parsed.prefix}${parsed.name} 这条命令。\n\n${adapterHelpText(core, conversation.adapterId)}`)
      return true
    }
    await say(core, conversation, `没有 ${parsed.prefix}${parsed.name} 这条命令。\n\n${helpText(core, conversation.adapterId)}`)
    return true
  }

  return runResolved(core, { conversation, person, parsed, command, prefixes })
}

/**
 * Find and, if allowed, run the command. Returns:
 *  - null  : not a known command, treat the text as normal chat
 *  - true  : handled (including "you may not do that"), the turn is done
 */
export async function runCommand(core, { conversation, person, text }) {
  const prefixes = commandPrefixesFor(core, conversation.adapterId)
  const parsed = parseCommand(text, prefixes)
  if (!parsed) return null
  return runParsed(core, { conversation, person, parsed, prefixes })
}

/**
 * Run a command chosen by the second-stage judge. Returns false when the
 * proposed command does not exist in the requested scope, so the caller can
 * fall back to normal chat instead of inventing a command error.
 */
export async function runCommandSpec(core, { conversation, person, scope, name, arg = '' }) {
  const wanted = scope === 'adapter' ? 'adapter' : 'kernel'
  const command = resolveCommand(core, { conversation, scope: wanted, name })
  if (!command) return false
  const prefixes = commandPrefixesFor(core, conversation.adapterId)
  const parsed = {
    scope: wanted,
    prefix: prefixes[wanted][0] || '',
    name: command.name,
    arg: String(arg || '').trim(),
  }
  return runResolved(core, { conversation, person, parsed, command, prefixes })
}

/**
 * Find a command after a mention or other prefix text in an addressed group
 * message. The engine uses it to spot command candidates and as the fallback
 * when the command judge is absent.
 */
export function commandFromText(text, prefixes = {}, { anywhere = false } = {}) {
  const raw = String(text || '').trim()
  if (!raw) return null
  if (!anywhere) return parseCommand(raw, prefixes)
  const candidates = []
  for (const scope of ['adapter', 'kernel']) {
    for (const prefix of normalizePrefixes(prefixes?.[scope])) {
      let from = 0
      while (from <= raw.length) {
        const index = raw.indexOf(prefix, from)
        if (index < 0) break
        const parsed = parseCommand(raw.slice(index), prefixes)
        if (parsed) {
          candidates.push({ index, parsed })
          break
        }
        from = index + Math.max(1, prefix.length)
      }
    }
  }
  candidates.sort((a, b) => a.index - b.index)
  return candidates[0]?.parsed || null
}

export function helpText(core, adapterId) {
  const prefix = commandPrefixesFor(core, adapterId).kernel[0] || ''
  const lines = [prefix ? `内核命令（前缀 ${prefix}）：` : '内核命令（当前适配器没有设置命令前缀）：']
  for (const command of KERNEL_COMMANDS) {
    const gate = command.ownerOnly === false ? '' : '（主人）'
    lines.push(`${prefix}${command.name} ${command.description || ''}${gate}`.trim())
  }
  return lines.join('\n')
}

export function adapterHelpText(core, adapterId) {
  const label = core.adapterLabel(adapterId)
  const commands = adapterCommands(core, adapterId)
  if (!commands.length) return `${label} 没有自己的命令。`
  const prefix = commandPrefixesFor(core, adapterId).adapter[0] || ''
  const lines = [prefix ? `${label} 的命令（前缀 ${prefix}，只在这个适配器里有效）：` : `${label} 的命令（没有设置命令前缀）：`]
  for (const command of commands) {
    const gate = command.ownerOnly === false ? '' : '（主人）'
    lines.push(`${prefix}${command.name} ${command.description || ''}${gate}`.trim())
  }
  return lines.join('\n')
}
