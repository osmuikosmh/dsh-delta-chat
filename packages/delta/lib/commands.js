/**
 * Slash commands only this transport can understand. The core dispatches
 * `/name arg` here after the owner gate; the wording stays in this package.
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
      return '用法：/relay list|add 域名|set 地址|remove 地址|login 地址 密码'
    },
  }

  const del = {
    name: 'delete',
    aliases: ['删除'],
    description: '删除本对话里的消息：/delete 12 15（消息 id 见消息页脚）',
    ownerOnly: true,
    async run({ conversation, arg }) {
      const ids = String(arg || '').split(/[\s,，]+/).map(Number).filter(Number.isFinite)
      if (!ids.length) return '要给消息 id，比如 /delete 12 15'
      const result = await adapter.deleteMessages({ chatId: conversation.chatId }, ids)
      return `删了 ${result.deleted ?? ids.length} 条`
    },
  }

  /**
   * Ask for a new address on another relay and make it the default. This is
   * "move where new friends write to", not a mailbox migration: old chats stay
   * on the old address, deltachat keeps both transports.
   */
  const move = {
    name: 'move',
    aliases: ['迁移'],
    description: '把新朋友入口迁到另一个中转：/move nine.testrun.org',
    ownerOnly: true,
    async run({ arg }) {
      const host = String(arg || '').trim()
      if (!host) return '用法：/move nine.testrun.org（先 add 再 set）'
      const added = await adapter.relayAdd(host)
      await adapter.relaySet(added.addr)
      return `新地址是 ${added.addr}，以后新朋友写这里；旧对话仍在原来的地址上。`
    },
  }

  return [relay, del, move]
}
