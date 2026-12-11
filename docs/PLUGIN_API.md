# 写一个 Ouk 聊天适配器

> 面向 DSH 插件开发者。内核包：`dsh-ouk-core`。本文档描述适配器必须实现的接口。
> 状态：草案（`api` 分支），接口在 1.0 前可能微调。

## 0. 心智模型

内核不知道「消息从哪来」。它只知道：

- **人**（person）：一个持久身份，拥有记忆、心情、工作区、会话
- **会话**（conversation）：`adapterId + chatId` 唯一确定的一段对话
- **消息**（message）：入站一条 / 出站一条

适配器的全部工作就是：**把某个软件的会话和消息，翻译成上面三样，再翻译回去。**

## 1. 最小适配器

```js
export const name = 'ouk-adapter-echo'

export function apply(ctx) {
  const core = ctx.get('oukCore')
  if (!core) throw new Error('需要先安装 dsh-ouk-core')

  const adapter = {
    id: 'echo',
    displayName: 'Echo（示例）',
    capabilities: { files: false, typing: false, readReceipts: false, groups: false },

    async start() {
      // 登录、建号、拉起后台进程都放这里。失败就 throw。
      this.timer = setInterval(() => {
        core.receiveMessage({
          adapterId: 'echo',
          chat: { id: 'demo', name: 'Demo', isGroup: false },
          sender: { id: 'demo', address: 'demo@echo', name: 'Demo' },
          message: { id: String(Date.now()), text: 'ping', at: Date.now(), attachments: [] },
          raw: null,
        })
      }, 60_000)
    },

    async stop() { clearInterval(this.timer) },

    // 内核要发消息时调用
    async send({ chatId }, { text }) {
      console.log('→', chatId, text)
      return { messageId: String(Date.now()) }
    },
  }

  ctx.effect(() => {
    core.attachAdapter(adapter).catch((error) => ctx.logger?.warn?.(`echo: ${error?.message || error}`))
    return () => core.detachAdapter('echo')
  })
}
```

一个能跑的最小适配器就这么多。下面逐项说明。

## 2. 适配器对象

| 字段 | 必需 | 说明 |
| --- | --- | --- |
| `id` | ✓ | 稳定标识，`^[a-z][a-z0-9-]*$`。写进状态文件，改名等于换人。 |
| `displayName` | ✓ | 设置页显示的名字 |
| `capabilities` | ✓ | 见 §3，内核据此决定发文件/typing/已读 |
| `start()` | ✓ | 幂等。抛错 → 内核把该适配器标为 down，不影响其它适配器 |
| `stop()` | ✓ | 释放进程/连接，不抛错 |
| `send(ref, msg)` | ✓ | 见 §4 |
| `sendFile(ref, file)` | `capabilities.files` | 见 §4 |
| `typing(ref, on)` | `capabilities.typing` | 失败必须静默 |
| `markRead(ref, ids)` | `capabilities.readReceipts` | 同上 |
| `describeChat(ref)` | 可选 | 内核不缓存时会问 |
| `contacts()` | `capabilities.contacts` | 返回 `[{address,name,fingerprint}]`，用于主人识别与配对 |
| `resolveAccount()` | 可选 | 返回 `{address, name}`；内核用它显示「我是谁」 |

`ref` 永远是 `{ chatId }`，`chatId` 是适配器自己定义的类型（字符串或数字均可，内核只做等值比较与存储）。

## 3. capabilities

```js
{ files, typing, readReceipts, groups, contacts, relay, reactions }
```

内核只会调用为 `true` 的方法。缺省一律 `false`。

## 4. 收发约定

### 4.1 出站 `send(ref, msg)`

```js
msg = {
  text: string,                 // 已由内核按人设写好，适配器不要再加工
  replyTo: messageId | null,    // 可选
  attachments: [{ path, mime, name }],  // 只有 capabilities.files 才可能出现
}
// 返回 { messageId } —— 内核用它去重（避免自己发的消息又被当成入站）
```

规则：

- **不要**在内核之外改写文本（不加签名、不截断）。
- 发送失败要 `throw`，内核会重试并记 `outbound.failed`。
- 同一条 `text` 可能重发（重试），用 `messageId` 去重。

### 4.2 入站 `core.receiveMessage(event)`

```js
{
  adapterId: 'delta-chat',
  chat: {
    id: string|number,
    name: string,
    isGroup: boolean,
    address: string|null,        // 一对一对方地址；群聊为 null
  },
  sender: {
    id: string|number,
    address: string,
    name: string,
    fingerprint: string|null,    // 有就带，主人识别用
  },
  message: {
    id: string|number,           // 适配器侧消息 id，用于去重与已读
    text: string,
    at: number,                  // 毫秒时间戳
    attachments: [{ path, mime, name, size }],
    quotedId: string|number|null,
  },
  raw: any,                      // 原样留档，内核不解释
}
```

规则：

- `receiveMessage` **不返回**任何东西，也不等待处理完成（内核自己排队）。
- 自己的消息不要上报（内核已按 `messageId` 去重，但省一步更好）。
- 附件必须先落成本地路径再上报；内核会把它移进对应人的工作区。

### 4.3 人（person）解析

```js
const person = core.resolvePerson({ adapterId, address, name, fingerprint })
// → { personId, isOwner, known }
```

内核默认规则：

1. `fingerprint` 匹配主人 → 主人
2. 该 `adapterId+address` 已绑定到某 personId → 那个人
3. 否则新建 person，并在 `~/.dsh/ouk/users/<personId>/` 建工作区

适配器若要自己决定归属（例如同一人多个账号），用：

```js
core.linkIdentity({ personId, adapterId, address })
```

### 4.4 适配器专有命令

内核解析 `[命令] 参数` 文本并做权限判断（主人 vs 朋友），然后把匹配到的命令交给注册者：

```js
core.registerCommands('delta-chat', {
  'relay': async ({ chatId, isOwner, arg }) => '…要发的回执…',
  'delete-friend': async ({ chatId, isOwner, arg }) => '…',
})
```

未注册的命令文本照常当普通消息处理。

### 4.5 适配器专有工具

适配器插件自己 `ctx.tools.register({ name: 'ouk_delta_rpc', … })`，工具内部优先调用
`ctx.get('oukCore')` 的公开方法，不要直接读内核状态文件。

## 5. 生命周期

```
DSH 启动
  core.start()        读 state.json、恢复会话、起定时器
  adapter.start()     登录；期间收到的消息直接 receiveMessage
  adapter down?       内核记 adapter-state，朋友消息积压，主人收到一条提示
DSH 停止
  core.stop()         先让子智能体收尾，再 adapter.stop()
```

内核停止时**不会**杀掉适配器的账号；下次启动适配器自己恢复。

## 6. 设置页 Tab

适配器客户端注入内核的 Tab slot：

```js
export function apply(ctx) {
  ctx.slots.inject('ouk.settings.tab', () => ctx.slots.register({
    name: 'ouk.settings.tab',
    id: 'delta-chat',
    title: 'Delta Chat',
    render: () => /* React 元素 */,
  }))
}
```

内核负责 Tab 外壳（标题 `Ouk core`），适配器只提供内容。

## 7. 本地联调

```bash
# 只装内核（无适配器）
dsh plugin add link:./packages/core

# 内核 + 示例适配器
dsh plugin add link:./packages/core link:./packages/delta-chat

# 看内核状态
curl -s -H 'sec-fetch-site: same-origin' http://127.0.0.1:3080/ouk-core/api | jq .status
```

日志约定：适配器用 `ctx.logger`，前缀 `[ouk:<id>]`；审计事件由内核写，
适配器只调 `core.audit({ adapterId, event, ... })`（可选）。

## 8. 检查清单

- [ ] `start()` 可重复调用不炸
- [ ] `stop()` 之后不再调用 `receiveMessage`
- [ ] 出站失败 `throw`，不吞
- [ ] 自己的回声不入站（或带 `messageId` 让内核去重）
- [ ] 附件落本地再上报
- [ ] `capabilities` 与实际能力一致
- [ ] 不 import 内核私有文件，只走 `ctx.get('oukCore')`
