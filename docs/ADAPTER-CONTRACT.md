# Ouk 适配器契约

> 内核像 OpenGL，适配器像显卡驱动：**外部世界的一切差异都消化在驱动里**，内核只认下文的通用对象。
> 判断一条代码该放哪：出现任何产品名（Delta Chat、QQ、微信、Telegram）、任何厂商 RPC 方法名、任何界面文案 → 属于适配器。

## 1. 内核只认这些对象

| 对象 | 内核字段 | 适配器怎么交 |
|---|---|---|
| **人** | `personId`、`name`、`address`、`isOwner`、`memory`/`longMemory`、`memories` | `resolvePerson({adapterId, address, name, fingerprint})` 或随 `receiveMessage` 一起给 |
| **会话** | key=`adapterId:chatId`、`name`、`isGroup`、`address`、`personId`、`history[]`、`historySeq`、`memoryUpto`、`mood` | `core.ensureConversation({adapterId, chatId, name, isGroup, personId})`，或让 `receiveMessage` 自动建 |
| **消息** | `text`、`senderId`、`senderName`、`ts`、`messageId`、`quote`、`mentions[]`、`attachments[]`、`sticker`、`viewType` | `core.receiveMessage({adapterId, chat, message})` |
| **附件** | `path`、`name`、`mime`、`bytes` | 先落到 `dataDir/inbox`，路径随消息给；内核再复制进人的 workspace |
| **状态** | `core.setPresence(online,{reason})` | 适配器实现 `setOnline()` 决定“在线”表现 |

内核负责：会话/人的持久化、历史与记忆压缩、提示词、调度与唤醒、回复拆条（**发几条由内核决定**）、主人闸门、工具挂载。适配器负责：连上外部网络、收发原语、把厂商消息翻译成上表、把“在线/已读/正在输入/删除”等动作翻译成厂商调用。

## 2. 适配器接口

```js
{
  id, displayName,
  capabilities: { files, typing, readReceipts, groups, contacts, rpc, presence, reactions },
  brief() -> string,          // [Transport] 段落，写“本传输是什么、模型怎么用它”，不许写进内核
  tools() -> ToolDef[],       // 本传输专属工具（access:'owner' 默认，'friend'|'both' 放开）
  async start({core}), async stop(),
  async send({chatId}, {text, replyTo}),
  async sendFile({chatId}, {path, caption}),
  async typing({chatId}, on) / markRead({chatId}, ids) / deleteMessages({chatId}, ids),
  async setOnline(online, {reason}),          // capabilities.presence
  rpcCall(method, params) / rpcHelp / rpcWrites[]  // capabilities.rpc
}
```

`tools()` 由内核挂载并套 owner 闸门（`packages/core/lib/adapter-tools.js`），适配器不需自己判断谁是主人。

## 3. 硬规则

1. **内核不出现产品名。** 提示词里只有 `{{transport}}` + `[Transport]`（来自 `brief()`）；`bindOwner` 不默认任何适配器。
2. **适配器不碰历史。** 不读也不写 `state.json`；回声去重、轮询游标、临时文件都在适配器自己的 `dataDir`。
3. **拆条归内核。** 内核传进来的 `text` 原样发出去：一次 `send()` 只发一条气泡，**不按换行、空行或长度拆分，也不合并**。
   “这句话先发、那句话后发”是内核的决定（子智能体在工具调用前后各说一段，内核就各发一条）；
   适配器连“要不要分成多条”都不判断。`packages/delta/test/transport.test.mjs` 里有一条用例专门钉这个。
4. **厂商工具必须走 `tools()`。** 例如 `ouk_relay`、`ouk_contacts`、`ouk_delete`；内核不 import 厂商代码。
5. **能力声明即契约。** `capabilities` 里为 false 的能力，内核不得调用；适配器也不得假装支持。
6. **只读 RPC 给别人，写操作只给主人。** 适配器声明 `rpcWrites` 白名单，内核按会话主人身份放行。

## 4. 当前实现状态

见 `TASKS-ouk.md`：内核侧（人/会话/历史/记忆/调度/工具挂载/主人闸门/传输中立提示词）已具备；Delta 适配器已实现 `send/sendFile/typing/markRead/deleteMessages/setOnline/rpcCall`；**缺**的是把 1.x 的适配器工具（relay、welcome、pair、delete、move、send_file 指令）搬进 `packages/delta`，以及 QQ/微信骨架。

## 工具、命令与配对

适配器可以自带两类东西，内核只负责“挂上去”和“把门”：

**工具**（模型可调）：`adapter.tools()` 返回工具定义数组。内核用 `mountAdapterTools` 挂载，默认 owner-only，工具定义里写 `access: 'friend' | 'both'` 才对好友开放；`detach` 时自动卸载。

**斜杠命令**（人打的字）：`adapter.commands()` 返回 `{name, aliases?, description?, ownerOnly?, run({core, conversation, person, arg})}`。内核在 `runCommand` 里识别 `/name arg`，默认 owner-only，`/help` 由内核自己列出全部命令。命令文本不进对话历史，也不触发子智能体。

**配对**：内核提供 `/pair 六位码`（`lib/pairing.js`）。没有主人时启动会生成 `state.pairCode`，设置页显示；输错 5 次锁 10 分钟。配对的命令是内核的，不是适配器的——任何适配器都不需要自己实现“谁是主人”。

**身份**：`person.identities[]` 记录 `{adapterId, address}`，`person.fingerprints[]` 记指纹；适配器只负责把 transport 的地址/指纹交给 `core.receiveMessage`，谁是主人由内核判定。
