/**
 * Transport-only commands (`//relay`, `//delete` when this adapter declares
 * `//` as its adapter prefix). The kernel dispatches them here after the owner
 * gate; kernel commands never reach this file.
 */
export function createDeltaCommands({ adapter }) {
  const relay = {
    name: 'relay',
    aliases: ['中转', '中转站', '服务器'],
    description: '中转站地址：list/add/set/remove/login',
    ownerOnly: true,
    async run({ arg }) {
      const [action = 'list', ...rest] = String(arg || '').trim().split(/\s+/)
      const target = rest.join(' ').trim()
      if (action === 'list' || action === '') {
        const list = await adapter.relays()
        return list.length ? list.map((item) => `${item.current ? '●' : '○'} ${item.addr}`).join('\n') : '还没有地址'
      }
      if (action === 'add') return `拿到新地址：${(await adapter.relayAdd(target)).addr}`
      if (action === 'set') return `新朋友以后写到 ${await adapter.relaySet(target)}`
      if (action === 'remove') return `删掉了 ${await adapter.relayRemove(target)}`
      if (action === 'login') {
        const [addr, password] = target.split(/\s+/, 2)
        return `接上已有邮箱：${(await adapter.relayLogin(addr, password)).addr}`
      }
      return '用法：//relay list|add 域名|set 地址|remove 地址|login 地址 密码'
    },
  }

  const del = {
    name: 'delete',
    aliases: ['删除'],
    description: '删除本对话里的消息：//delete 12 15（消息 id 见消息页脚）',
    ownerOnly: true,
    async run({ conversation, arg }) {
      const ids = String(arg || '').split(/[\s,，]+/).map(Number).filter(Number.isFinite)
      if (!ids.length) return '要给消息 id，比如 //delete 12 15'
      const result = await adapter.deleteMessages({ chatId: conversation.chatId }, ids)
      return `删了 ${result.deleted ?? ids.length} 条`
    },
  }

  /** This transport's own view; the kernel's status command never mentions relays. */
  const status = {
    name: 'status',
    aliases: ['状态'],
    description: '这个适配器自己的状态：地址、账号 id、邀请链接',
    ownerOnly: true,
    async run() {
      const lines = [
        `适配器：Delta Chat（${adapter.running ? '运行中' : '已停止'}）`,
        `地址：${adapter.addr || '未就绪'}`,
        `accountId：${adapter.accountId ?? '—'}`,
        `数据：${adapter.dataDir}`,
      ]
      return lines.join('\n')
    },
  }

  return [relay, status, del]
}
