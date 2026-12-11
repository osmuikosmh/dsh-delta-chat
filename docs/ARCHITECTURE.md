# Ouk 架构：内核 + 聊天适配器

> 状态：草案（`api` 分支）。待确认项见文末「未决问题」。

## 1. 一句话

内核（Ouk core）只懂「人、消息、记忆、时间」，不懂任何聊天软件；
聊天适配器（adapter）只懂「某个聊天软件的收发」，不懂人设、记忆和模型。
两边用 §4 的 API 对接。

```
                ┌────────────────────────── Ouk core ──────────────────────────┐
 Delta Chat ──►  │  receive_message() → 人(identity) → 记忆/心情 → 子智能体 → 回合 │
 (adapter)  ◄──  │  send_message() ← 出站队列（回复/主动/定时/文件）              │
                │  数据：用户、记忆、提示词、会话、时间表、审计                    │
                └───────────────────────────────────────────────────────────────┘
```

## 2. 职责边界

| 能力 | 内核 | 适配器 |
| --- | --- | --- |
| 账号/登录/中转站/联系人 | ✗ | ✓（各软件自己的账号体系） |
| 收消息、发消息、已读、typing、附件收发 | ✗ | ✓ |
| 把「某软件里的一个对话」映射到内核用户（人） | 提供 API，不猜 | ✓ 决定 |
| 人设、说话方式、提示词文件 | ✓ | ✗ |
| 记忆（短期/中期/长期）、心情、笔记 | ✓ | ✗ |
| 子智能体、DSH 会话、工具权限 | ✓ | ✗ |
| 定时消息、主动唤醒、安静时段 | ✓（用适配器的 `wake` 能力） | ✗ |
| 群聊判定、@提及 | 使用适配器上报的字段 | ✓ 上报 |
| 主人识别（指纹/地址/配对码） | ✓ 内核规则 | 提供联系人与指纹查询 |
| 归档插件会话语义 | ✓ | ✗ |
| 传输专有命令（中转站、删好友、换账号） | 解析与授权 | ✓ 执行 |

边界原则：**内核不 import 任何传输库**（`@deltachat/*`、`rpc.js` 不得被内核引用），
**适配器不 import 内核私有模块**（只能用 §4 的公开 API + 事件）。

## 3. 目录与包

```
packages/
  core/                 dsh-ouk-core        内核插件（DSH plugin，服务名 oukCore）
    index.js            工具注册 + 设置 API + 生命周期
    lib/                现有 service.js 中与传输无关的部分拆出
    client/             设置页（顶部 Tab 外壳）
    docs/               本文档 + PLUGIN_API.md
  delta-chat/           dsh-ouk-delta-chat  内置适配器（DSH plugin）
    index.js            注册 adapter，暴露 delta 专有工具
    lib/rpc.js          JSON-RPC 客户端（原样搬）
    lib/rpc-binary.js
    lib/relay*         中转站
    client/             设置页里的「Delta Chat」Tab
```

内核插件在 `ctx.provide('oukCore', service)`；适配器启动时 `await ctx.get('oukCore').attachAdapter(adapter)`，
内核停止时逐个 `adapter.stop()`。

DSH 侧一个进程可以只装内核（无适配器＝安静的库），也可以内核 + N 个适配器。

## 4. API（详见 PLUGIN_API.md）

内核暴露一个对象，适配器实现一个对象。

### 4.1 适配器实现（内核调用）

```js
const adapter = {
  id: 'delta-chat',                 // 稳定标识，写进数据里
  displayName: 'Delta Chat',
  capabilities: { files: true, typing: true, readReceipts: true, groups: true, contacts: true, relay: true },

  async start(ctx) {},              // 登录/建号；失败要 throw，内核会把适配器标记为 down
  async stop() {},

  // 内核 → 对方
  async send({ chatId }, { text, replyTo, attachments }) {},   // 返回 { messageId }
  async sendFile({ chatId }, { path, caption, mime }) {},
  async typing({ chatId }, on) {},
  async markRead({ chatId }, messageIds) {},

  // 内核需要的元数据
  async describeChat({ chatId }) {},       // { name, isGroup, members, address }
  async contacts() {},                     // [{ address, name, fingerprint? }]
};
```

### 4.2 内核提供（适配器调用）

```js
core.attachAdapter(adapter)                      // 注册 + start，幂等
core.detachAdapter('delta-chat')

// 入站：适配器收到一条消息就调它，不等待处理完成
core.receiveMessage({
  adapterId: 'delta-chat',
  chat:   { id, name, isGroup, address },
  sender: { id, address, name, fingerprint },
  message:{ id, text, at, attachments: [{ path, mime, name, size }], quotedId },
  raw:    any,                                   // 原样留档，内核不解释
})

// 用户（人）解析：适配器负责决定「这个传输身份是谁」
core.resolvePerson({ adapterId, address, name, fingerprint })  // → { personId, isOwner, known }
core.linkIdentity({ personId, adapterId, address })            // 同一个人的第二个账号

// 出站能力查询（内核决定要不要发文件/typing）
core.capabilities('delta-chat')

// 适配器专用命令：内核把 [命令] 文本路由过来，适配器执行
core.registerCommands('delta-chat', { relay: fn, 'delete-friend': fn })
```

### 4.3 事件

| 事件 | 方向 | 说明 |
| --- | --- | --- |
| `ouk/message` | 内核内部 | 收到入站消息（已归一化） |
| `ouk/sent` | 内核 → 适配器 | 一条出站消息已交给适配器 |
| `ouk/adapter-state` | 适配器 → 内核 | `{ id, state: 'up'|'down'|'error', detail }` |

## 5. 数据归属

```
~/.dsh/ouk/                      内核
  state.json                     人、会话、时间表、心情、统计
  memory/                        记忆页（每人一页 + index.md）
  prompts/persona.md, limits.md  人设文件（可热改）
  prompts/evolve.md
  audit.jsonl
  users/<personId>/workspace/    每个人的工作区（子智能体的 cwd）
  adapters/delta-chat/           适配器（账号、中转站、传输侧状态）
```

迁移：首次启动若 `~/.dsh/ouk` 不存在而 `~/.dsh/delta-chat` 存在，整体复制并改写审计/配置里的路径；
`state.json` 里的 `chatId` 保留为「该适配器下的会话 id」，同时写入 `adapterId`。

## 6. 设置页

一个设置卡片，标题 `Ouk core`，顶部一排 Tab：

```
[核心] [提示词] [记忆] [时间] [适配器]
```

- 核心：启停、模型、账号摘要、权限说明
- 提示词：persona.md 编辑、翻译状态
- 记忆：记忆页概览、清空/导出
- 时间：唤醒间隔、最快间隔、安静时段、定时消息
- 适配器：每个适配器一个子 Tab（由适配器插件用客户端 slot `ouk.settings.tab` 注入）

内核客户端注册 slot `ouk.settings.tab`；适配器在自己的 client 里 `ctx.slots.inject('ouk.settings.tab', …)`。

## 7. 兼容

- 旧工具名 `delta_chat_*` 在过渡期保留为别名，新名字 `ouk_*`；适配器专有工具（rpc/relay/owner/delete-friend/move）由适配器注册，名字带前缀 `ouk_delta_*`。
- 旧配置 `config.json` 的键继续读，写回时迁移到 `ouk` 命名。

## 8. 决策记录（已定）

1. **包布局**：单仓库 workspaces，`packages/core` + `packages/delta-chat`；根 `package.json` 仍保留 1.x 入口直到 T6。
2. **工具改名**：切到 `ouk_*`，`delta_chat_*` 保留别名一个版本。
3. **数据迁移**：首次启动自动从 `~/.dsh/delta-chat` 复制到 `~/.dsh/ouk`，原件保留，幂等，失败不动原件。
4. **命名**：`dsh-ouk-core` / `dsh-ouk-delta-chat`，服务名 `oukCore`，数据目录 `~/.dsh/ouk`，设置卡片标题 `Ouk core`。
5. **人与群**：同一个人跨适配器按指纹/地址自动合并；群聊先按「一个会话 + 单人事实」处理，多人发言留到 2.1。
