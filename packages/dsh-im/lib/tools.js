const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'text'],
  properties: {
    ok: { type: 'boolean' },
    text: { type: 'string' },
  },
}

const render = (_args, value) => [{ type: 'text', text: String(value?.text || (value?.ok ? '完成' : '失败')) }]

const sessionOf = (exec) => String(exec?.agent?.session?.id || exec?.agent?.id || exec?.session?.id || '')

function targetChatId(core, args, exec) {
  const explicit = String(args.chatId || '').trim()
  if (explicit) return explicit
  const conversation = core.conversationForSession(sessionOf(exec))
  if (conversation?.adapterId === 'dsh-im' && conversation.chatId) return String(conversation.chatId)
  return ''
}

function formatResult(result) {
  if (typeof result === 'string') return result
  try {
    return JSON.stringify(result, null, 2)
  } catch {
    return String(result)
  }
}

function memberIds(args) {
  const values = []
  if (Array.isArray(args.memberOpenIds)) values.push(...args.memberOpenIds)
  if (Array.isArray(args.members)) values.push(...args.members)
  for (const key of ['memberOpenId', 'member']) {
    if (args[key]) values.push(args[key])
  }
  return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))]
}

function resolveMemberOpenIds(core, chatId, values) {
  let members = []
  try {
    const conversation = chatId ? core.conversation('dsh-im', chatId) : null
    const group = conversation?.personId ? core.person(conversation.personId) : null
    members = Array.isArray(group?.members) ? group.members : []
  } catch {}
  return values.map((value) => {
    const wanted = String(value || '').trim().toLowerCase()
    const named = (member) => {
      let person = null
      try { person = member?.personId ? core.person(member.personId) : null } catch {}
      return [member?.externalId, member?.personId, member?.address, member?.name, person?.name]
    }
    const exact = members.find((member) => named(member).some((part) => String(part || '').trim().toLowerCase() === wanted))
    const partial = exact || members.find((member) => named(member).some((part) => part && String(part).toLowerCase().includes(wanted)))
    const member = partial
    return member ? String(member.externalId || member.address || member.personId || value) : String(value)
  }).filter(Boolean)
}

function recallProtected(core, conversation, entry) {
  if (!entry || entry.role === 'me') return false
  const group = conversation?.personId ? core.person?.(conversation.personId) : null
  if (!group || group.kind !== 'group') return false
  const members = Array.isArray(group.members) ? group.members : []
  const byPerson = entry.personId ? members.find((member) => member.personId === entry.personId) : null
  const byName = !byPerson && entry.name
    ? members.find((member) => String(member?.name || '').trim().toLowerCase() === String(entry.name).trim().toLowerCase())
    : null
  const role = (byPerson || byName)?.role || entry.senderRole || ''
  return role === 'admin' || role === 'owner'
}

export function createDshImTools({ adapter, core }) {
  const act = () => (typeof adapter === 'function' ? adapter() : adapter)

  const recall = {
    name: 'ouk_message_recall',
    description: '撤回 DSH IM 会话里的消息。默认撤回当前会话最近一条自己发出的消息；from="others" 可选择别人消息，name 可按发送者过滤，messageId 可指定任意消息。撤回别人的消息需要当前机器人有平台权限（例如 QQ 群管理员），平台不支持或拒绝时会返回错误。',
    parameters: {
      type: 'object',
      properties: {
        count: { type: 'integer', minimum: 1, maximum: 20, description: '没有 messageId 时要撤回最近几条匹配的消息，默认 1' },
        ago: { type: 'integer', minimum: 0, maximum: 20, description: '先从最近匹配的消息里跳过几条，默认 0' },
        from: { type: 'string', enum: ['me', 'others', 'any'], description: '选择谁的消息，默认 me；有权限时可用 others/any 管理群聊' },
        name: { type: 'string', description: '可选发送者名字，匹配别人消息时使用' },
        messageId: { type: 'string', description: '要撤回的消息 ID（Ouk 历史里的 messageId 或平台消息 ID）' },
        chatId: { type: 'string', description: 'DSH IM 会话 key；默认当前会话' },
      },
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      let chatId = targetChatId(core, args, exec)
      let ids = []
      if (args.messageId) {
        ids = [String(args.messageId).trim()].filter(Boolean)
        if (!chatId) {
          const found = Object.values(core.state?.conversations || {}).find((conversation) =>
            conversation.adapterId === 'dsh-im'
            && Array.isArray(conversation.history)
            && conversation.history.some((entry) => String(entry.messageId ?? '') === ids[0]))
          chatId = found?.chatId ? String(found.chatId) : ''
        }
      } else {
        const conversation = chatId ? core.conversation('dsh-im', chatId) : null
        const from = ['me', 'others', 'any'].includes(args.from) ? args.from : 'me'
        const wantedName = String(args.name || '').trim().toLowerCase()
        let pool = (conversation?.history || []).filter((entry) => entry.messageId)
        if (from === 'me') pool = pool.filter((entry) => entry.role === 'me')
        else if (from === 'others') pool = pool.filter((entry) => entry.role !== 'me')
        if (wantedName) pool = pool.filter((entry) => entry.role !== 'me' && String(entry.name || '').trim().toLowerCase() === wantedName)
        const count = Math.min(20, Math.max(1, Number(args.count) || 1))
        const ago = Math.min(20, Math.max(0, Math.floor(Number(args.ago) || 0)))
        ids = pool.slice(0, Math.max(0, pool.length - ago)).slice(-count).map((entry) => String(entry.messageId))
      }
      if (!chatId) return { ok: false, text: '不知道撤回哪个 DSH IM 会话里的消息' }
      if (!ids.length) return { ok: false, text: '这个会话里没有找到可撤回的消息 ID' }
      const conversation = core.conversation('dsh-im', chatId)
      const protectedIds = new Set(ids.filter((id) => {
        const entry = (conversation?.history || []).find((item) => String(item.messageId ?? '') === String(id))
        return entry && recallProtected(core, conversation, entry)
      }).map(String))
      ids = ids.filter((id) => !protectedIds.has(String(id)))
      if (!ids.length) {
        return { ok: false, text: '群管理员和群主的消息不能撤回。' }
      }
      try {
        const transport = act()
        const recallFn = typeof transport.recallMessages === 'function' ? transport.recallMessages.bind(transport) : transport.deleteMessages.bind(transport)
        const result = await recallFn({ chatId }, ids)
        const failed = result.errors || []
        const failedIds = new Set(failed.map((item) => String(item.messageId)))
        const removed = new Set(ids.filter((id) => !failedIds.has(id)))
        const conversation = core.conversation('dsh-im', chatId)
        if (conversation && removed.size) {
          conversation.history = (conversation.history || []).filter((entry) => !removed.has(String(entry.messageId)))
          await core.save?.()
        }
        const text = `已撤回 ${result.deleted || 0} 条${failed.length ? `，失败 ${failed.length} 条：${failed.map((item) => `${item.messageId}: ${item.error}`).join('；')}` : ''}`
        return { ok: failed.length === 0, text }
      } catch (error) {
        return { ok: false, text: String(error?.message || error) }
      }
    },
  }

  const groupAdmin = {
    name: 'ouk_group_admin',
    description: 'QQ 群管理（机器人需要是群管理员并在 QQ 平台开启对应能力）：查看/审批入群申请，查询/设置/解除成员禁言，批量移除群成员。只能在 QQ 群里使用。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['join_requests', 'approve_join', 'decline_join', 'mute_state', 'mute', 'unmute', 'kick'],
        },
        memberOpenId: { type: 'string', description: '单个群成员 openid（审批/禁言/移除）' },
        memberOpenIds: { type: 'array', items: { type: 'string' }, description: '多个群成员 openid（禁言/移除，单次最多 20 个）' },
        member: { type: 'string', description: '群成员名字、personId 或 openid；比 openid 更好记' },
        members: { type: 'array', items: { type: 'string' }, description: '多个群成员名字、personId 或 openid' },
        joinRequestId: { type: 'string', description: '入群申请 ID，审批时回传' },
        reason: { type: 'string', description: '拒绝入群的理由' },
        blacklist: { type: 'boolean', description: '拒绝入群时是否同时加入群黑名单' },
        minutes: { type: 'integer', minimum: 1, maximum: 43200, description: '禁言分钟数（最长 30 天）' },
        expireAt: { type: 'string', description: '禁言到期时间（RFC3339）；提供时优先于 minutes' },
        op: { type: 'string', enum: ['add', 'update'], description: '禁言操作，默认 add' },
        cursor: { type: 'string', description: '入群申请列表分页游标' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '入群申请列表单页数量' },
        chatId: { type: 'string', description: 'DSH IM 会话 key；默认当前会话' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      const chatId = targetChatId(core, args, exec)
      if (!chatId) return { ok: false, text: '不知道管理哪个 DSH IM 群聊' }
      const requested = memberIds(args)
      const openIds = resolveMemberOpenIds(core, chatId, requested)
      if ((args.action === 'approve_join' || args.action === 'decline_join' || args.action === 'mute' || args.action === 'unmute' || args.action === 'kick') && !openIds.length) {
        return { ok: false, text: '要给群成员（member/members 或 openid）' }
      }
      const callArgs = { ...args }
      if (openIds.length) {
        callArgs.memberOpenId = openIds[0]
        callArgs.memberOpenIds = openIds
      }
      delete callArgs.member
      delete callArgs.members
      try {
        const result = await act().groupAction(chatId, String(args.action || ''), callArgs)
        return { ok: true, text: formatResult(result) }
      } catch (error) {
        return { ok: false, text: String(error?.message || error) }
      }
    },
  }

  return [recall, groupAdmin]
}
