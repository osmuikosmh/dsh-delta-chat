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

function isOwner(core, exec) {
  return Boolean(core.isOwnerExecution?.(exec))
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
  if (args.memberOpenId) values.push(args.memberOpenId)
  return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))]
}

export function createDshImTools({ adapter, core }) {
  const act = () => (typeof adapter === 'function' ? adapter() : adapter)

  const recall = {
    name: 'ouk_message_recall',
    description: '撤回 DSH IM 会话里已经发出的消息。默认撤回当前会话最近一条自己发出的消息；也可以传 messageId。QQ 官方机器人通常只能撤回自己 2 分钟内的消息，需要平台开启撤回能力。',
    parameters: {
      type: 'object',
      properties: {
        count: { type: 'integer', minimum: 1, maximum: 20, description: '没有 messageId 时要撤回最近几条自己发出的消息，默认 1' },
        messageId: { type: 'string', description: '要撤回的消息 ID（Ouk 历史里的 messageId 或平台消息 ID）' },
        chatId: { type: 'string', description: 'DSH IM 会话 key；默认当前会话' },
      },
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args = {}, exec) {
      if (!isOwner(core, exec)) return { ok: false, text: '只有主人可以撤回消息。' }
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
        const count = Math.min(20, Math.max(1, Number(args.count) || 1))
        ids = (conversation?.history || [])
          .filter((entry) => entry.role === 'me' && entry.messageId)
          .slice(-count)
          .map((entry) => String(entry.messageId))
      }
      if (!chatId) return { ok: false, text: '不知道撤回哪个 DSH IM 会话里的消息' }
      if (!ids.length) return { ok: false, text: '这个会话里没有找到可撤回的消息 ID' }
      try {
        const result = await act().deleteMessages({ chatId }, ids)
        const failed = result.errors || []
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
      if (!isOwner(core, exec)) return { ok: false, text: '只有主人可以管理 QQ 群。' }
      const chatId = targetChatId(core, args, exec)
      if (!chatId) return { ok: false, text: '不知道管理哪个 DSH IM 群聊' }
      if ((args.action === 'approve_join' || args.action === 'decline_join' || args.action === 'mute' || args.action === 'unmute' || args.action === 'kick') && !memberIds(args).length) {
        return { ok: false, text: '要给群成员 openid（memberOpenId 或 memberOpenIds）' }
      }
      try {
        const result = await act().groupAction(chatId, String(args.action || ''), args)
        return { ok: true, text: formatResult(result) }
      } catch (error) {
        return { ok: false, text: String(error?.message || error) }
      }
    },
  }

  return [recall, groupAdmin]
}
