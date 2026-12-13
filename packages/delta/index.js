import { registerDeltaApi } from './lib/api.js'
import { registerTool as registerAliased } from './lib/aliases.js'

export const name = 'dsh-ouk-delta-chat'
export const inject = ['oukCore', 'tools']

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

/**
 * Delta Chat as an Ouk adapter. The core stays the only thing that talks to
 * the model; this plugin only moves messages and files.
 */
export function apply(ctx, rawConfig = {}) {
  const core = ctx.oukCore
  // The core discovers this package's `dsh.ouk.adapter` manifest and loads the
  // transport itself; this plugin only ships the tools and the settings card.
  const transport = () => core.adapters.get('delta-chat')?.adapter || null
  const requireTransport = () => {
    const adapter = transport()
    if (!adapter) throw new Error('Delta Chat 适配器已关闭（在内核的适配器页里打开它）')
    return adapter
  }
  const mountApi = (webServer) => {
    registerDeltaApi({ ctx, core, adapter: requireTransport, webServer, logger: ctx.logger }).catch((error) => {
      ctx.logger?.warn?.(`[ouk] delta api: ${error?.message || error}`)
    })
  }
  if (typeof ctx.inject === 'function') {
    try { ctx.inject(['webServer'], (webCtx) => mountApi(webCtx.webServer || webCtx.get('webServer'))) } catch {}
  } else {
    mountApi(typeof ctx.get === 'function' ? ctx.get('webServer') : null)
  }

  registerAliased(ctx, {
    name: 'ouk_relay',
    description: '管理这个账号各处的中转站（relay）地址。action=list 看现有地址；action=add 传 target（域名，如 nine.testrun.org）申请一个新地址；action=set 传 address 指定新好友该写到哪个地址。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'set'], description: '要做什么，默认 list' },
        target: { type: 'string', description: 'action=add 时的中转站域名' },
        address: { type: 'string', description: 'action=set 时要启用的地址' },
      },
    },
    output: { schema: OUTPUT_SCHEMA, render },
    execute: async ({ action = 'list', target = '', address = '' } = {}) => {
      if (action === 'add') {
        const added = await requireTransport().relayAdd(target)
        return { ok: true, text: `已在 ${added.host} 拿到地址：${added.addr}` }
      }
      if (action === 'set') {
        const addr = await requireTransport().relaySet(address)
        return { ok: true, text: `新好友现在应该写到：${addr}` }
      }
      const list = await requireTransport().relays()
      if (!list.length) return { ok: true, text: '还没有中转站地址（适配器可能没启动）' }
      return { ok: true, text: list.map((item) => `${item.current ? '▶' : ' '} ${item.addr}（${item.host}）`).join('\n') }
    },
  })

  registerAliased(ctx, {
    name: 'ouk_contacts',
    description: '列出 Delta Chat 联系人（地址、名字、指纹），用来找人或者确认某个地址是谁。',
    parameters: { type: 'object', properties: {} },
    output: { schema: OUTPUT_SCHEMA, render },
    execute: async () => {
      const list = await requireTransport().contacts()
      if (!list.length) return { ok: true, text: '没有联系人' }
      return { ok: true, text: list.map((item) => `${item.name || '（没名字）'} <${item.address}>${item.fingerprint ? ` 指纹 ${item.fingerprint}` : ''}`).join('\n') }
    },
  })


  registerAliased(ctx, {
    name: 'ouk_send_file',
    description: '把本机上的图片或文件通过 Delta Chat 发出去。默认发给最后一次说话的主人会话，chatId 可以指定别的会话。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件绝对路径，例如 /sdcard/DCIM/cat.png' },
        caption: { type: 'string', description: '随附件一起发的一句话' },
        chatId: { type: 'number', description: '可选：发给哪个会话，默认主人会话' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    execute: async ({ path, caption = '', chatId } = {}) => {
      const file = String(path || '').trim()
      if (!file) return { ok: false, text: '要发哪个文件？' }
      let target = Number(chatId) || 0
      if (!target) {
        const owner = core.ownerPerson()
        const mine = Object.values(core.state.conversations).filter((item) => owner && item.personId === owner.id)
        mine.sort((a, b) => Number(b.lastIncomingAt || 0) - Number(a.lastIncomingAt || 0))
        target = Number(mine[0]?.chatId) || 0
      }
      if (!target) return { ok: false, text: '还没有能发的会话' }
      try {
        const result = await requireTransport().sendFile({ chatId: target }, { path: file, caption })
        return result?.messageId
          ? { ok: true, text: `已发送 ${file} 到会话 ${target}` }
          : { ok: false, text: '文件没有发出去，看审计日志里的 attachment.error' }
      } catch (error) {
        return { ok: false, text: `发送失败：${error?.message || error}`, error: String(error?.message || error) }
      }
    },
  })

  registerAliased(ctx, {
    name: 'ouk_owner',
    description: '看或设置主人。不带参数显示当前主人；给 address（或 fingerprint）把那个人设为主人。',
    parameters: {
      type: 'object',
      properties: {
        address: { type: 'string', description: '主人的地址' },
        fingerprint: { type: 'string', description: '主人的指纹（40 位十六进制）' },
      },
    },
    output: { schema: OUTPUT_SCHEMA, render },
    execute: async ({ address = '', fingerprint = '' } = {}) => {
      if (address || fingerprint) {
        const person = core.bindOwner({ adapterId: requireTransport().id, address, fingerprint, name: address })
        return { ok: true, text: `主人已设为 ${person.name || person.id}（${(person.identities || []).map((item) => item.address).join(' / ')}）` }
      }
      const person = core.ownerPerson()
      if (!person) return { ok: true, text: '还没有绑定主人' }
      return { ok: true, text: `主人：${person.name || person.id}\n地址：${(person.identities || []).map((item) => item.address).join(' / ') || '—'}\n指纹：${(person.fingerprints || []).join(' ') || '—'}` }
    },
  })

  registerAliased(ctx, {
    name: 'ouk_delete',
    description: '删掉一段会话里的若干条消息（按会话历史的 messageId）。chatId + count 表示删最近 count 条；不传 count 默认 1。',
    parameters: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: '会话 id（state.json 里的 chatId）' },
        count: { type: 'number', description: '删最近几条，默认 1' },
      },
      required: ['chatId'],
    },
    output: { schema: OUTPUT_SCHEMA, render },
    execute: async ({ chatId, count = 1 } = {}) => {
      const conversation = core.conversation(requireTransport().id, String(chatId))
      if (!conversation) return { ok: false, text: `找不到会话 ${chatId}` }
      const ids = conversation.history.slice(-Math.max(1, Number(count) || 1)).map((item) => item.messageId).filter((id) => id !== undefined && id !== null)
      if (!ids.length) return { ok: false, text: '那段历史里没有可删的消息 id' }
      await requireTransport().deleteMessages({ chatId }, ids)
      return { ok: true, text: `删了 ${ids.length} 条` }
    },
  })

  registerAliased(ctx, {
    name: 'ouk_move',
    description: '把消息挪到另一个会话（复制一段对话到别处）。fromChatId + toChatId + count。',
    parameters: {
      type: 'object',
      properties: {
        fromChatId: { type: 'string', description: '原会话 id' },
        toChatId: { type: 'string', description: '目标会话 id' },
        count: { type: 'number', description: '挪最近几条，默认 1' },
      },
      required: ['fromChatId', 'toChatId'],
    },
    output: { schema: OUTPUT_SCHEMA, render },
    execute: async ({ fromChatId, toChatId, count = 1 } = {}) => {
      const conversation = core.conversation(transport().id, String(fromChatId))
      if (!conversation) return { ok: false, text: `找不到会话 ${fromChatId}` }
      const ids = conversation.history.slice(-Math.max(1, Number(count) || 1)).map((item) => item.messageId).filter((id) => id !== undefined && id !== null)
      if (!ids.length) return { ok: false, text: '那段历史里没有可挪的消息 id' }
      await requireTransport().moveMessages({ chatId: fromChatId }, ids, toChatId)
      return { ok: true, text: `挪了 ${ids.length} 条` }
    },
  })

  registerAliased(ctx, {
    name: 'ouk_delta_status',
    description: 'Delta Chat transport status: account address, invite link, whether it is up, and how many messages it has polled.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', additionalProperties: false, required: ['ok', 'text'], properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: String(value?.text || '') }],
    },
    async execute() {
      const adapter = transport()
      if (!adapter) return { ok: true, text: '适配器已关闭（在内核的适配器页里打开它）' }
      const lines = [
        `适配器：${adapter.running ? '运行中' : '已停止'}`,
        `账号：${adapter.addr || '未就绪'}`,
        `accountId：${adapter.accountId ?? '—'}`,
        `邀请链接：${adapter.invite || '（未生成）'}`,
        `数据：${adapter.dataDir}`,
      ]
      return { ok: true, text: lines.join('\n') }
    },
  })

  return transport()
}
